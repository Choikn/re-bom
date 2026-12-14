# scripts/infra — 개발 인프라 끄기/켜기, 관리 화면 열기

개발 k3s 를 켜고 끄는 손 스위치. 개발은 사람이 켠다: 전원 스케줄러(`infra/terraform/scheduler`)는 k3s 를 켜지 않고, 켜 둔 채 잊은 것만 끈다. **사람이 직접 실행한다** (AGENTS.md 5번).
RDS 는 운영(EKS)과 같이 쓴다. `start` 는 RDS 가 꺼져 있으면 켜지만, `stop` 은 `-IncludeDb`(`--include-db`) 를 줄 때만 RDS 를 끈다.

| 파일 | 내용 |
|---|---|
| `dev-power.ps1` | Windows PowerShell 7 용 (주로 이것) |
| `dev-power.sh` | macOS·Linux·Git Bash 용. 같은 동작 |
| `dev-tunnel.ps1` / `dev-tunnel.sh` | SSM 포트포워딩 한 번(서버 80 → 내 PC 8080)으로 `http://argocd.localhost:8080`, `http://airflow.localhost:8080`, 웹 `http://localhost:8080` 을 연다. `-LocalPort` / `--port` 로 바꾼다 |
| `eks-tunnel.ps1` / `eks-tunnel.sh` | 운영 EKS 용. `aws eks update-kubeconfig`(context `rebom-eks`) 뒤 `kubectl port-forward svc/traefik 8080:80`. 주소는 `dev-tunnel` 과 같다. k3s 와 동시에 켤 때는 `-LocalPort 18080` |

대상: 태그 `Project=rebom`, `Stage=dev` 인 EC2 전부(k3s 서버, 추가 노드) + RDS `rebom-dev-pg`(`infra/terraform/database` 출력 `identifier` 가 있으면 그 값).
끄지 않는 것: S3, ECR, Secrets Manager, VPC (NAT·로드밸런서·탄력적 IP 는 없다. S3 게이트웨이 엔드포인트는 무료).

## 사용법

```powershell
.\scripts\infra\dev-power.ps1 status                 # 상태만 (바꾸지 않음)
.\scripts\infra\dev-power.ps1 stop                   # 확인 질문 뒤 k3s 끄기 (RDS 는 그대로)
.\scripts\infra\dev-power.ps1 stop -IncludeDb        # RDS 까지 (운영 웹·DAG 도 멈춘다. 오래 쉴 때만)
.\scripts\infra\dev-power.ps1 start                  # 확인 질문 뒤 켜기
.\scripts\infra\dev-power.ps1 stop -Yes              # 질문 없이
.\scripts\infra\dev-power.ps1 status -Profile rebom -Region ap-northeast-2
```

```bash
scripts/infra/dev-power.sh status|stop|start [--profile rebom] [--region ap-northeast-2] [--include-db] [--yes]
```

- **stop**: 추가 노드 → 서버. 멈출 때까지 기다린다. `-IncludeDb` 면 그 뒤 RDS 도 (5~10분)
- **start**: RDS 를 켜서 available 까지 기다린 뒤(Airflow 가 메타 DB 를 찾음) 서버 → 추가 노드. SSM 이 Online 이 될 때까지 기다리고 6443 포트포워딩 명령을 보여 준다
- 이미 원하는 상태인 것은 건너뛴다. 시작 전에 자격 증명 계정이 `559987919299` 인지 확인하고, 아니면 멈춘다
- 로그인이 만료되면: 콘솔에 rebom-admin 으로 들어간 상태에서 `aws login --profile rebom-login`

출력 예 (`status`):

```
종류 이름                 역할       상태      SSM    ID
---- ----                 ----       ----      ---    --
EC2  rebom-dev-k3s-server k3s-server running   Online i-00d51057503809599
RDS  rebom-dev-pg         postgres   available -      rebom-dev-pg
```

## 주의

- **RDS 는 꺼도 7일 뒤 AWS 가 저절로 켠다.** 스케줄러가 매일 새벽에 켜고 끄므로 보통은 신경 쓸 필요 없다. 스케줄러를 멈춰 두고 오래 쉴 때는 7일 안에 다시 `stop -IncludeDb` 한다.
- 끄기 회차 시간대(평일 19:00~23:30, 매일 04:00~07:30)에 손으로 켜면 돌고 있는 DAG 가 없을 때 30분 안에 스케줄러가 다시 끈다. 늦게까지 쓰려면 `infra/terraform/scheduler` 의 `schedule_enabled = false`.
- 꺼 두어도 EBS 디스크(50GB), RDS 스토리지(20GB), S3·ECR 저장 요금은 나간다.
- EC2 를 껐다 켜면 퍼블릭 IP 가 바뀐다. SSM 은 인스턴스 ID 로 붙으므로 상관없다. 켠 뒤 6443 포트포워딩은 다시 켜야 한다.
- 03:00 Airflow 수집 시간에 꺼져 있으면 그날은 건너뛰고, 다음 실행 때 마지막 성공일부터 따라잡는다.
- **테라폼과 같이 쓸 때**: compute 의 `server_state` 가 `running`/`stopped` 면 apply 때 그 상태로 되돌린다. 스크립트로 전원을 관리할 때는 `infra/terraform/compute/terraform.tfvars` 에 `server_state = "manual"` 을 두고 compute 를 한 번 apply 한다 (테라폼 상태에서 전원 리소스만 빠지고 인스턴스는 그대로). RDS 는 테라폼이 전원을 관리하지 않아 충돌이 없다.
- `dev-power.ps1` 은 PowerShell 7(`pwsh`) 기준이다. Windows PowerShell 5.1 은 BOM 없는 UTF-8 한글을 잘못 읽는다.
