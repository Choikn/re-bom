# infra/terraform/scheduler — 전원 자동 켜기·끄기 (개발 k3s + 운영 EKS 노드 + 공용 RDS)

k3s EC2(서버 + 추가 노드), 운영 EKS 노드 그룹(desired 0↔N), RDS 를 정해진 시각에 켜고 끈다. CloudFront·S3·ECR·EKS 제어 영역·NLB 는 건드리지 않는다(켜 둔 채).
EKS 노드는 2026-12-14 부터 같이 끈다: RDS 가 꺼지면 운영 웹·Airflow 도 쓸 수 없고, 노드만 켜 두면 Airflow 파드가 메타 DB 를 못 찾아 재시작을 반복한다.
RDS 는 운영(EKS 검색 API·운영 DAG, DB `rebom`)과 개발(k3s, DB `rebom_dev`)이 같이 쓴다.
운영도 이 시간표를 따른다(2026-12-11 결정): 꺼진 동안 공개 웹은 DB 오류를 낸다.
기본 구간 (Asia/Seoul), `windows` 변수로 바꾼다:

| 구간 | 요일 | 켜기 (RDS·EKS 노드 / k3s EC2) | 끄기 시도 | 확인 실패여도 끄는 시각 |
|---|---|---|---|---|
| `night` (03:00 운영 수집 DAG `rescue_ingest`, EKS) | 매일 | 02:25 / 켜지 않음(`ec2_start = false`) | 04:00, 04:30 … 07:30 | 06:00 |
| `day` (근무 시간) | 월~금 | 08:45 / 켜지 않음(`ec2_start = false`) | 19:00, 19:30 … 23:30 | 23:00 |

개발 k3s 는 사람이 켠다(`scripts/infra/dev-power.ps1 start`, 2026-12-11 결정). 스케줄러는 켜 둔 채 잊은 k3s 를 끄기 회차에 끈다(방어).
주말 낮(그리고 평일 19:00 이후)에는 운영 웹도 꺼져 있다. 주말 09:20 `daily_alert` 는 돌지 않는다.

| 리소스 | 내용 |
|---|---|
| `aws_scheduler_schedule.db_start["<구간>"]` | RDS `StartDBInstance` 를 바로 호출. EC2 보다 `db_start_lead_minutes`(15분) 먼저 |
| `aws_scheduler_schedule.eks_start["<구간>"]` | 같은 Lambda 를 `{"action": "start_eks"}` 로 부른다. RDS 켜기와 같은 시각. 노드 그룹 desired 를 `eks_node_groups` 수로 올린다(이미 그 이상이면 그대로) |
| `aws_scheduler_schedule.ec2_start["<구간>"]` | EC2 `StartInstances` 를 바로 호출. `ec2_start = false` 인 구간은 없다(기본값은 두 구간 모두 false 라 만들어지지 않는다) |
| `aws_scheduler_schedule.stop["<구간>"]` | 끄기 Lambda 호출. `stop` 부터 `stop_retry_minutes`(30분) 간격으로 `retry_until_hour` 시대 끝까지 |
| `aws_lambda_function.stop` | `lambda/stop_dev.py`. 아래 순서로 판단하고 끈다 |
| `aws_iam_role.scheduler`, `aws_iam_role.stop_lambda` | 대상 인스턴스·RDS 하나로 좁힌 권한 |

켜고 끌 대상은 `compute`·`database` 상태 파일 출력(`server_instance_id`, `agent_instance_ids`, `identifier`)에서 읽는다.
`compute` 에서 `agent_count` 를 바꾸면 이 폴더도 다시 apply 한다.

## 끄기 Lambda 판단 순서

0. **운영(EKS) Airflow 먼저:** EKS API 로 `airflow` 네임스페이스의 스케줄러 파드(`component=scheduler`)에 exec 해서 같은 방법으로 센다.
   k3s 서버가 꺼져 있어도 본다. 운영 DAG(03:00 수집 연쇄)는 여기서 돈다.
   - Lambda 역할은 EKS access entry 로 그룹 `rebom:power-guard` 에 들어간다(`iam.tf`, 클러스터 정책 없음).
   - 클러스터 안 권한은 `infra/k8s/power-guard` Role 뿐이다(airflow 네임스페이스 파드 조회·exec). Argo CD `airflow`(EKS)가 관리한다.
   - 권한이 없거나 스케줄러가 재시작 중이면 확인 실패로 보고 2번을 따른다. `eks_cluster_name = ""` 이면 건너뛴다.
1. 서버가 켜져 있으면 SSM Run Command 로 서버에서 스케줄러(Deployment 또는 StatefulSet `airflow-scheduler`)에
   `kubectl exec` 로 들어가 메타 DB 의 `running`·`queued` DAG run 수를 센다. 1개 이상이면 **끄지 않고** 다음 회차(30분 뒤)에 다시 본다.
   그래서 03:00 수집이 04:00 넘어 길어져도 끝난 뒤 회차에 꺼진다.
   Deployment 와 StatefulSet 둘 다 없을 때만 Airflow 가 없다고 보고 바로 끈다. 조회가 실패하면 없다고 보지 않고 3번으로 간다.
2. 어느 쪽이든 확인 자체가 실패하면(EKS 권한·API 오류, SSM 오프라인, k8s API 응답 없음, 스케줄러 파드 이상) 구간의 `force_after` 전에는 끄지 않고, 그 뒤 회차에는 끈다.
   DAG 이 돌고 있다고 확인되면 마지막 회차(07:30 / 23:30)까지 끄지 않는다 → 켜진 채로 다음 구간의 끄기에서 다시 시도한다.
3. 켜져 있는 EC2 를 모두 끄고, EKS 노드 그룹 desired 를 0 으로, RDS 가 `available` 이면 끈다.

맨 앞에서: EC2·EKS 노드·RDS 가 이미 모두 꺼져 있으면 DAG 확인 없이 "nothing to stop" 으로 끝낸다(노드가 0 이면 EKS 확인은 늘 실패한다).

주의: 끄기 회차 시간대(19:00~23:30, 04:00~07:30)에 손으로 켜면(`scripts/infra/dev-power.ps1 start`) DAG 이 안 돌고 있으면 30분 안에 다시 꺼진다.
늦게까지 쓰려면 `schedule_enabled = false` 로 apply 해 스케줄을 멈춘다. 주말 낮에 손으로 켠 것은 새벽 구간의 끄기(다음 날 04:00~)가 끈다.

## 실행

`rebom-admin` 역할 프로필로 실행한다(IAM 역할을 만든다). `compute`·`database` 를 먼저 apply 해야 한다.

```bash
cd infra/terraform/scheduler
cp terraform.tfvars.example terraform.tfvars
terraform init
terraform plan
terraform apply
```

상태 파일: `rebom-tfstate-559987919299` 버킷의 `scheduler/terraform.tfstate`.

**compute 의 `server_state` 를 `manual` 로 둔다.** `running`/`stopped` 로 두면 스케줄이 바꾼 전원을 다음 compute apply 가 되돌린다.

## apply 뒤 확인

```bash
# 판단만 하고 아무것도 끄지 않는다 (DAG 확인 명령이 서버에서 제대로 도는지 본다)
aws lambda invoke --profile rebom --region ap-northeast-2 --function-name rebom-dev-power-stop --cli-binary-format raw-in-base64-out --payload '{"dry_run": true}' out.json
cat out.json
# 로그
# EKS 노드 켜기 판단만 (desired 를 바꾸지 않는다)
aws lambda invoke --profile rebom --region ap-northeast-2 --function-name rebom-dev-power-stop --cli-binary-format raw-in-base64-out --payload '{"action": "start_eks", "dry_run": true}' out.json
aws logs tail /aws/lambda/rebom-dev-power-stop --profile rebom --region ap-northeast-2 --since 1h
```

## 자주 바꾸는 값 (`terraform.tfvars`)

| 변수 | 기본 | 설명 |
|---|---|---|
| `windows` | 위 표 | 구간별 `days`(cron 요일), `start`, `stop`, `retry_until_hour`, `force_after`. `retry_until_hour` 는 다음 구간 RDS 켜기보다 충분히 앞으로 (RDS 가 멈추는 중이면 켜기가 실패한다) |
| `schedule_enabled` | `true` | `false` 면 스케줄만 멈춘다(DISABLED) |
| `stop_retry_minutes` | `30` | 끄기 재시도 간격 |
| `db_start_lead_minutes` | `15` | RDS·EKS 노드를 구간 `start` 보다 먼저 켜는 시간 |
| `eks_node_groups` | `{ on-demand = 1, spot = 1 }` | 켤 때 노드 그룹별 노드 수. `{}` 면 EKS 노드를 건드리지 않는다(24시간 켜 둠) |

## 알아 둘 것

- RDS 는 멈춘 지 **7일**이 지나면 AWS 가 자동으로 켠다. 새벽 구간이 매일 켜므로 문제없다.
  `schedule_enabled = false` 로 오래 둘 때는 7일 뒤 RDS 가 혼자 켜져 요금이 나간다(그 경우 `dev-power.ps1 stop`).
- 새벽 구간은 수집 DAG `rescue_ingest`(매일 03:00, `dags/rescue_ingest.py`)에 맞춘 것이다. DAG 시각을 바꾸면 `windows.night` 도 같이 바꾼다.
  켠 뒤 20분 안에 k3s·Airflow 가 다 떠야 03:00 실행을 놓치지 않는다. 놓치면(catchup=False) 그날은 건너뛰고, DAG 이 다음 날 마지막 성공일부터 따라잡는다.
- EKS 노드는 켜는 데 3~5분(EC2 기동 + 노드 등록 + 파드 배치) 걸린다. RDS 와 같이 켜므로 03:00 수집까지 30분 넘게 여유가 있다.
  손으로 운영을 켜야 하면(스케줄 밖): RDS 를 켜고 `aws lambda invoke ... --payload '{"action": "start_eks"}'`. 끄기 회차 시간대면 30분 안에 다시 꺼진다(위 주의).
- 켜기 순서: RDS 가 먼저 켜지지만 15분 안에 `available` 이 안 되면 Airflow 파드가 잠깐 재시작을 반복하다가 붙는다.
