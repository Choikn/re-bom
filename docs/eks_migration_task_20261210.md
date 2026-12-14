# 작업 지시서: EKS 운영 클러스터 추가 (k3s 는 개발용으로 유지)

작성 2026-12-10. 이 레포의 규칙은 `AGENTS.md` 를 따른다. 이 문서와 다르면 `AGENTS.md` 가 우선이고, 차이를 사용자에게 알린다.
인프라 적용(`terraform apply`, `helm install`, `kubectl apply` 등)은 사람이 한다. AI 도구는 `fmt`·`validate`·`plan` 까지만 하고 적용 명령문을 적어 넘긴다.

## 0. 한 줄 요약

지금의 k3s(EC2 한 대)는 개발용으로 그대로 두고, 운영용 **EKS 클러스터**를 같은 VPC 에 새로 만든다.
노드는 **관리형 노드 그룹**을 **NAT 없는 public 서브넷**에 두고, 진입점은 k3s 와 같은 **Traefik** 을 **내부 NLB** 뒤에 둔다.
CloudFront 는 전환 단계(T4)에서 origin 을 k3s EC2 → 내부 NLB 로 바꾼다.

## 1. 결정 (2026-12-10, lemin)

| 항목 | 결정 | 이유 |
|---|---|---|
| k3s | 개발용으로 유지. 지우지 않는다 | 개발·실험은 싸게, 운영만 EKS |
| 노드 방식 | 관리형 노드 그룹 (AL2023) | 추가 요금 없음, 노드 수 0↔N 으로 켜고 끄기 쉬움, SSM 접속 유지 |
| 노드 크기 | t3.large × 2: 온디맨드 1 + 스팟 1 | VPC CNI 노드당 파드 35개. Airflow·Argo CD·앱을 나눠 싣는다 |
| 나가는 길 | NAT 없음. 노드 전용 public 서브넷 + 공인 IP | NAT Gateway 월 약 $43 절약. 지금 k3s 와 같은 방식 |
| 진입점 | Traefik (Helm) + 내부 NLB (AWS Load Balancer Controller) | k3s 와 Ingress·관리 화면 호스트 규칙을 똑같이 쓴다. 코드 변경 없음 |
| 파드 AWS 권한 | EKS Pod Identity (파드별 역할) | 노드 역할을 모든 파드가 같이 쓰지 않게 한다 |
| 클러스터 이름·버전 | `rebom-eks`, `Stage = prod`, Kubernetes 1.36 (표준 지원 2027-08-02 까지) | 6절 답 |
| kubectl 권한 | `rebom-admin` 클러스터 관리자, `rebom-developer` 클러스터 전체 쓰기(Edit, RBAC·네임스페이스·CRD 제외) | 6절 답 |
| Airflow DAG 실행 위치 | **운영 DAG 는 EKS 가 늘 돌린다**(`main`, prod 데이터). k3s 는 `develop` DAG 를 개발 데이터(Silver·Gold `test`, DB `rebom_dev`)로 돌린다. 메타 DB 도 따로 | 2026-12-11 변경(6절 4·6번). 처음 정한 'k3s 우선·EKS 대기'는 개발과 운영 데이터가 같아 분리가 안 돼 버림 |
| 개발·운영 데이터 | 같은 RDS 인스턴스에 데이터베이스를 나눈다: 운영 `rebom`, 개발 `rebom_dev`. Bronze 는 하나(개발은 prod Bronze 를 읽기만), Silver·Gold 는 `prod`/`test` 환경 | 2026-12-11 결정. RDS 인스턴스를 더 만들지 않는다(비용) |
| 개발 환경 전원 | k3s(개발)는 **필요할 때 사람이 켠다**. 켜기 스케줄 없음, Airflow 시간 스케줄 없음(DAG 는 손으로 실행). 끄기는 자동으로 남긴다(켜 둔 채 잊는 경우 방어) | 2026-12-11 결정. 개발할 때만 쓰므로. 단 T3·T4 가 끝나기 전에는 바꾸지 않는다(T5) |
| 시크릿 이름 | `rebom/<stage>/...` 로 맞춘다. 운영 DB `rebom/prod/rebom-db`, 개발 DB `rebom/dev/rebom-db`. 코드 기본값은 **dev** (설정을 빠뜨리면 운영이 아니라 개발에 붙게) | 2026-12-11 결정. 지금 `rebom/dev/rebom-db` 가 실제로는 운영 DB 를 가리킴 |
| RDS 전원 | 24시간 켜 둔다(운영 서비스 시간) | 6절 답. 개발 DB 도 같은 인스턴스라 같이 켜져 있다 |
| 운영 배포 브랜치 | **EKS(운영)는 `main` 을 받는다.** k3s(개발)는 지금처럼 `develop`. `main` 에 머지되면 `:main`·`sha-` 이미지를 빌드하고 `deploy/prod` 에 태그를 기록한다. EKS Argo CD 는 values 를 `main`, 웹 매니페스트를 `deploy/prod` 에서 읽는다 | 2026-12-11 결정. 운영 반영은 `develop` → `main` PR(merge commit)로만 |
| 관리 화면 | 공개하지 않음. `kubectl port-forward svc/traefik 8080:80` 후 `*.localhost:8080` | k3s 의 SSM 터널 방식과 주소가 같다. ALB·CloudFront 로 열지 않는다 |

예상 고정비(월): EKS 제어 영역 약 $73 + 내부 NLB 약 $18 + 공인 IP 2개 약 $7 ≈ **$100 + 노드 요금**.
제어 영역은 노드를 0대로 내려도 요금이 나간다. 표준 지원(Standard) 버전만 쓴다(연장 지원은 시간당 $0.60 추가).

### 지켜야 할 기존 원칙

- 관리 화면(Argo CD, Airflow)은 밖에 열지 않는다 (CloudFront origin request policy `AllViewerExceptHostHeader` 유지).
- 비밀값은 Secrets Manager `rebom/*` 에서만 읽는다.
- Helm 차트·컨트롤러 버전은 나온 지 2주 지난 것을 쓴다(기존 `apps/airflow.yaml` 원칙). 2026-12-10 기준:
  - AWS Load Balancer Controller **v3.6.3** (2026-11-13) — IAM 정책도 이 태그의 `docs/install/iam_policy.json`
  - Traefik 차트 **v42.4.1** (2026-11-17)
- k3s 와 EKS 가 같은 매니페스트(`infra/k8s/*`)를 쓴다. 환경 차이는 values·kustomize overlay 로만 나눈다.
- 브랜치: k3s 는 `develop`·`deploy/dev`·`:develop` 이미지, EKS 는 `main`·`deploy/prod`·`:main` 이미지. 둘을 섞지 않는다. `deploy/prod` 도 `deploy/dev` 처럼 CI 만 쓴다.
- `main` 은 2026-12-11 기준 `develop` 보다 커밋 323개 뒤다(마지막 반영 #99). EKS 에 앱을 처음 올리기 전에 `develop` → `main` PR 을 한 번 머지해야 values·overlay 파일이 `main` 에 생긴다.

## 2. 보안 조건 (A안: public 노드)

노드에 공인 IP 가 있으므로, 설정 실수 하나가 곧 인터넷 노출이다. 아래를 Terraform·매니페스트로 강제한다.

| # | 위험 | 막는 방법 | 넣는 곳 |
|---|---|---|---|
| 1 | LB Controller 가 노드 보안그룹에 인바운드를 자동 추가 (internet-facing·instance 타깃이면 NodePort 가 인터넷에 열림) | Traefik Service 하나만 `LoadBalancer`: `internal` + `target-type: ip` + `allocateLoadBalancerNodePorts: false`. NLB 보안그룹은 CloudFront VPC origin 보안그룹에서만 받음. 다른 Service 는 `ClusterIP` | T2 Traefik values, T4 |
| 2 | 노드 그룹 `remote_access` 에 SSH 키만 주면 22 가 0.0.0.0/0 으로 열림 | `remote_access` 를 쓰지 않는다. 런치 템플릿에 키 없음. 접속은 SSM | T1 |
| 3 | 공인 IP 자동 할당 서브넷에 다른 리소스가 생기면 공인 IP 를 받음 | 기존 public a·c 는 그대로(자동 할당 끔). **EKS 노드 전용 public 서브넷** a·c(10.0.3.0/24, 10.0.4.0/24)를 새로 만들어 거기서만 켠다. ELB 태그를 달지 않는다 | T1 network |
| 4 | 보안그룹 한 겹뿐 | 노드 서브넷 NACL: VPC 안은 허용, 인터넷에서 오는 TCP 22·10250·30000~32767, UDP 30000~32767 거부, 나머지 TCP 1024~65535(응답)·ICMP 허용 | T1 network |
| 4-1 | 위 NACL 이 파드 SNAT 응답을 막을 수 있음 (VPC CNI 기본 `--random-fully` 는 1024~65535 아무 포트나 씀) | VPC CNI `AWS_VPC_K8S_CNI_RANDOMIZESNAT=none`. 원래 포트(32768~60999)를 유지하므로 거부 범위와 겹치지 않는다 | T1 addons |
| 5 | 파드가 IMDS 로 노드 역할 자격 증명을 가져감 | 런치 템플릿 IMDSv2 필수 + hop limit 1. 노드 역할은 EKS 워커·CNI·ECR 받기·SSM 만. 앱 권한은 Pod Identity | T1, T3 |
| 5-1 | hop limit 1 이면 LB Controller 가 IMDS 로 region·VPC 를 못 찾음 | 차트 values 에 `region`·`vpcId` 를 직접 넣는다 | T2 |
| 6 | hostNetwork·hostPort 파드가 노드 공인 IP 에 포트를 엶 | 앱 네임스페이스에 Pod Security Admission `baseline` (enforce). Traefik 은 hostPort 없이 | T2 |
| 7 | 나가는 트래픽 전체 허용 | 이번에는 유지(k3s 와 같음). 필요하면 나중에 443·80·RDS 5432 만 | 보류 |
| 8 | 나가는 IP 가 노드 교체 때마다 바뀜 | 지금 외부 API 는 IP 허용 목록을 쓰지 않아 문제없음. 생기면 NAT+EIP 검토 | — |
| 9 | 인터넷 스캔 | 1·4 를 지키면 응답하는 포트 없음. GuardDuty(EKS 보호)는 선택 | 보류 |
| 10 | EKS API 엔드포인트 | private 접근 켬(노드는 VPC 안으로), public 접근은 IAM 인증(access entry)만. 인증 방식 `API`, 만든 사람 자동 관리자 끔 | T1 |

## 3. 작업 단위 (PR 하나씩, 앞 PR 이 머지된 뒤 다음 브랜치)

### T1 `infra/common-eks-cluster` — 네트워크 + 클러스터 + 노드 그룹

| 파일 | 내용 |
|---|---|
| `infra/terraform/network/` | EKS 노드 전용 public 서브넷 a·c (자동 공인 IP 켬, public 경로표), 그 서브넷 전용 NACL(2절 4번), 출력 `eks_node_subnet_ids` |
| `infra/terraform/eks/` (새 폴더) | 클러스터(제어 영역 ENI 는 private a·c), 관리형 노드 그룹 2개(on-demand, spot), 런치 템플릿(IMDSv2 hop 1, gp3 암호화, 키 없음), 클러스터·노드 IAM 역할, 애드온(vpc-cni·kube-proxy·eks-pod-identity-agent·coredns), access entry(`rebom-admin`), 감사 로그(보관 14일), LB Controller Pod Identity 역할, RDS 5432 허용 규칙(클러스터 보안그룹 → RDS 보안그룹) |
| `docs/eks_migration_task_20261210.md` | 이 문서 |

- 노드 그룹 `desired_size` 는 Terraform 이 덮어쓰지 않는다(`ignore_changes`). 켜고 끄기는 T5 스케줄러가 한다.
- 적용 순서: `network` → `eks`.

### T2 `infra/common-eks-ingress` — Argo CD·LB Controller·Traefik

- Argo CD 를 EKS 에 설치하는 values overlay (k3s 전용 `nodeSelector` 제거, Ingress 는 그대로 `traefik`).
- EKS 용 Argo CD 앱 묶음(`infra/k8s/argocd/apps-eks/`): `aws-load-balancer-controller`(차트 3.6.3, `region`·`vpcId`·`clusterName` 직접), `traefik`(차트 42.4.1, Service: internal NLB·ip 타깃·NodePort 없음), `rebom-web`. values 는 `main` 에서 읽는다.
- `rebom-web` 은 `deploy/prod` 의 `infra/k8s/web-eks` (k3s 전용 `nodeSelector` 를 빼고, API 에 운영 DB 시크릿 `rebom/prod/rebom-db`·`REBOM_OPS_ENV=prod` 를 명시한 overlay). 파드 권한(T3)이 생긴 뒤에 등록한다.
- 이미지 빌드(`build-images.yml`): `main` push 도 받아 `:main`·`sha-` 태그로 올리고 `deploy/prod` 에 기록. `infra/terraform/registry` 의 OIDC 허용 브랜치에 `refs/heads/main` 추가.
- 앱 네임스페이스 PSA `baseline` 라벨 (k3s 에도 같이 붙어도 무해).
- 관리 화면 접속 스크립트: `scripts/infra/eks-tunnel.ps1`·`.sh` (`aws eks update-kubeconfig` + `kubectl port-forward`).

### T3a — 개발·운영 데이터 분리 (2026-12-11 추가, 순서는 2026-12-11 다시 잡음)

같은 RDS 인스턴스(db.t4g.micro) 안에서 데이터베이스와 사용자로 나눈다(운영 `rebom`/`rebom`, 개발 `rebom_dev`/`rebom_dev`). 인스턴스 비용은 그대로, 시크릿 하나(월 약 $0.40) 추가.
개발 DB 는 사용자도 따로 둔다. 같은 사용자면 개발 파드가 DB 이름만 바꿔 운영 DB 에 붙을 수 있다.

**순서가 중요하다.** T4 전까지 공개 웹(CloudFront)은 k3s 검색 API 를 보고, 그 API 는 기본 시크릿 `rebom/dev/rebom-db` 를 쓴다.
그래서 `rebom/dev/rebom-db` 를 개발 DB 로 바꾸는 일(④)은 **T3·T4 가 끝나 운영이 EKS 로 넘어간 뒤**에만 한다. 먼저 하면 공개 웹이 빈 개발 DB 를 본다.

| 순서 | 할 일 | 누가 | 상태 |
|---|---|---|---|
| ① | 운영 DB 시크릿 `rebom/prod/rebom-db` 생성(값은 지금 `rebom/dev/rebom-db` 와 같음), 운영 DAG·EKS `rebom-web` 에 명시 | 사람 + AI | 끝 (#209, T2 `web-eks`) |
| ② | DAG 실행 환경 설정화: `dags/pipeline_stage.py` 가 `REBOM_STAGE`(prod·dev)·`REBOM_IMAGE_TAG`(develop·main)·`REBOM_NODE_SELECTOR` 로 Silver·Gold 환경, DB 시크릿, 이미지 태그, 노드, 시간표(dev 는 없음)를 정한다. 셋 다 없으면 import 오류로 멈춘다. k3s 는 당분간 `prod`·`develop`·`rebom/pool=main`(지금과 같은 동작) | AI (PR) | 끝 (#210) |
| ③ | T3: 파드별 권한, EKS Airflow(`prod`·`main`·`rebom.io/capacity=on-demand`, 메타 DB `airflow_prod`), EKS `rebom-web` 등록 → T4: CloudFront → EKS | AI + 사람 | T3 끝(#211, 2026-12-11 운영 DAG EKS 로), T4 진행 중(#213) |
| ④ | 개발 분리 전환 (한 번에): DB·사용자 `rebom_dev` 생성 + `vector` 확장(`infra/k8s/db-init/rebom-dev-job.yaml`) + 마이그레이션(001~) → `rebom/dev/rebom-db` 를 새 사용자·DB 로 교체 → k3s `REBOM_STAGE=dev`(`values-k3s.yaml`) → 개발 서버 수동 운영(T5 규칙). 명령은 `infra/terraform/database/README.md` "개발 DB rebom_dev". 운영 활성 버전 전환 명령에 `REBOM_DB_SECRET_ID=rebom/prod/rebom-db` 를 넣었다(AGENTS.md 6번) | 사람 (AI 는 `status`·`--dry-run` 까지, 명령문 작성) | T4 뒤 (PR 준비됨) |
| ⑤ | 개발 데이터 복사 도구(prod → test·`rebom_dev`, 아래 절) | AI (PR) | ④ 뒤 |
| ⑥ | 시크릿 권한 분리: k3s 노드 역할(`compute/iam.tf` `ReadAppSecrets`)을 `rebom/*` → `rebom/dev/*` + 공용 키(`rebom/api/*`, `rebom/thedogapi`)만(`var.secret_prefixes`). 운영 키는 EKS 파드 역할(T3)만 | AI (PR) + 사람 apply | 준비됨 (아래 순서) |
| ⑦ | 다른 시크릿도 `rebom/<stage>/<용도>/<이름>` 으로. 코드는 `REBOM_STAGE`(없으면 dev)로 이름을 만든다(`rebom.common.secret_names`), DAG 는 파드마다 `REBOM_STAGE` 를 넣는다. 복사는 `scripts/infra/copy-stage-secrets.ps1` (표는 아래) | AI + 사람 | ⑥ 과 같이 |

**⑥·⑦ 옮기는 순서** (값은 화면에 내지 않는다)

| 옛 이름 | 운영(EKS) | 개발(k3s) |
|---|---|---|
| `rebom/embed/prod/gemini_api_key` | `rebom/prod/embed/gemini_api_key` | `rebom/dev/embed/gemini_api_key` |
| `rebom/embed/prod/haiku-5.5` | `rebom/prod/embed/haiku-5.5` | `rebom/dev/embed/haiku-5.5` |
| `rebom/ingest/prod/slack_webhook_url` | `rebom/prod/ingest/slack_webhook_url` | `rebom/dev/ingest/slack_webhook_url` (개발 채널 웹훅으로 바꿔도 됨) |
| `rebom/alert/prod/airflow_api` | `rebom/prod/alert/airflow_api` | 없음 (출근 요약은 운영만) |
| `rebom/alert/prod/openrouter_mgmt_key` | `rebom/prod/alert/openrouter_mgmt_key` | 없음 |
| `rebom/tag/prod/jev_api_key` | `rebom/prod/tag/jev_api_key` | `rebom/dev/tag/jev_api_key` |
| `rebom/dev/data-go-kr` | `rebom/prod/data-go-kr` | 그대로 |

1. `scripts/infra/copy-stage-secrets.ps1 -Action copy` → 다시 인자 없이 돌려 모두 '같음'
2. `terraform -chdir=infra/terraform/eks apply` (파드 역할에 새 이름 추가, 옛 이름은 남김)
3. 이 PR 을 develop 에 머지 → k3s(개발) 가 `rebom/dev/...` 를 쓴다
4. `terraform -chdir=infra/terraform/compute apply` (k3s 노드 역할을 `rebom/dev/` + 공용으로 좁힘)
5. develop → main 릴리스 → EKS(운영)가 `rebom/prod/...` 를 쓴다. 다음 03:00 실행이 성공하면
6. 옛 이름 7개를 지우고(`delete-secret`, 복구 기간 7일 이상), `pod_roles.tf` 의 '옛 이름' 세 줄을 빼고 eks apply

- 개발은 수집(`rescue_incremental`)을 하지 않는다. 개발 데이터는 매일 만들지 않고 개발할 때 운영에서 복사해 온다(아래 '개발 데이터 복사').
- 개발 웹(k3s)은 `rebom_dev` 를 보므로, 처음 전체 복사 전까지 검색 결과가 비어 있다.
- 비용: 개발이 운영과 같이 태깅·임베딩을 매일 돌리면 그 비용이 거의 두 배가 된다(사진 태깅 장당 약 $0.0033, 글 태깅 전체 14,909건 $2.45, 사진 임베딩 장당 $0.000116). 그래서 개발은 모델을 다시 부르지 않고 운영 결과를 복사해 쓴다.

#### 개발 데이터 복사 (prod → test·`rebom_dev`, 손으로 실행)

목적: 바뀐 코드를 **운영과 같은 데이터**로 시험한다. 개발을 시작할 때 한 번 복사하고, 그 위에서 바뀐 단계만 다시 돌린다.

| 방식 | 언제 | 내용 |
|---|---|---|
| 전체 복사 (먼저 만든다) | 개발을 시작할 때, 운영과 똑같이 맞출 때 | Silver prod → test, Gold prod → test, RDS `rebom` → `rebom_dev`. test 를 운영의 한 시점으로 **덮어쓴다**(새 키만 더하지 않음). 모델 호출 없음 |
| 부분 복사 (필요해지면) | 전체 복사가 느리거나 일부만 필요할 때 | 표·기간·건수(예: 최근 N일, 공고 N건)를 골라 복사 |

- 비용(2026-12-11 실측 운영 Gold 1.1GB, 파일 9,061개): S3 요청 한 번에 1센트 미만, 같은 리전이라 전송 무료, test 저장 월 약 $0.03. 모델을 한 번 다시 돌리는 것(사진 1,000장 태깅 약 $3.3)보다 훨씬 싸다.
- 메모리: 표 전체를 한 번에 읽지 않는다. 파일·묶음 단위로 읽고 쓴다(`gold_promote` 는 표 전체를 메모리에 올리므로 그대로 쓰지 않는다). 파드 메모리 한도 안에서 돌아야 한다.
- 표 고르기: 기본은 개발에 필요한 표(태그, 벡터, 레지스트리, 보호소, 실행 입력). 요청·추론 로그처럼 큰 기록 표는 옵션으로만.
- 정리: 덮어쓰기·되풀이로 test 표에 스냅샷·작은 파일이 쌓이므로 복사 뒤 오래된 스냅샷을 정리(expire)한다.
- 바뀐 단계를 시험할 때만 그 단계를 test 에서 직접 돌린다(태깅·임베딩은 `--limit`, 예: 사진 50장 약 $0.17).
- 운영 쪽은 읽기만 한다. 복사 명령은 방향을 prod → test 로 고정하고, 대상이 prod 이면 멈춘다.
- `active_version` 은 DB 마다 따로다. 개발 DB 의 활성 버전 전환도 `python -m rebom.serving.sync activate` 로 사람이 한다(AGENTS.md 6번).
- 같은 인스턴스라 개발 쪽 무거운 작업이 운영 응답을 느리게 할 수 있다. 개발 DAG 는 운영 DAG 시간(03:00~)을 피한다.

### T3 `infra/common-eks-pod-roles` — 파드별 권한 + Airflow

- Pod Identity 역할(`infra/terraform/eks/pod_roles.tf`): 서비스 계정 하나에 역할 하나. k3s 노드 역할(`compute/iam.tf`) 권한을 쪼개고 시크릿은 운영 것만.

  | 역할 | 서비스 계정 | 권한 |
  |---|---|---|
  | `ingest` | `rebom-ingest/rebom-ingest` (수집·임베딩·RDS 동기화·대화 정리·출근 요약) | 데이터 버킷, Glue, `rebom/prod/rebom-db`, `rebom/{embed,ingest,alert}/prod/*` |
  | `storage` | `rebom-storage/rebom-storage` | 데이터 버킷, Glue |
  | `tag-img`·`tag-jev` | `rebom-tag-img/rebom-tag-img`, `rebom-tag-jev/rebom-tag-jev` | 데이터 버킷, Glue (OpenRouter 키는 K8s Secret) |
  | `api` | `rebom-web/rebom-api` (`web-eks` overlay 에 새로) | `rebom/prod/rebom-db` |
  | `airflow` | `airflow/airflow-{scheduler,dag-processor,api-server}` | 원격 로그 `logs/airflow-prod/` 만 |
- EKS 노드는 IMDS hop 1 이라 파드가 리전을 못 읽는다. 운영 DAG 의 모든 파드와 검색 API 에 `AWS_DEFAULT_REGION` 을 넣었다(`tests/test_dag_db_secret.py`).
- Airflow values 를 공통(`values.yaml`) + 환경별(`values-k3s.yaml`, `values-eks.yaml`)로 나눴다(Helm 은 여러 파일 사이에서 키를 지우지 못함). EKS: 온디맨드 노드, git-sync·이미지 `main`, 로그 `logs/airflow-prod/`, 새 DAG 멈춤. 차트 버전은 k3s 와 같다.
- 메타 DB 는 **k3s 와 따로** 둔다: 같은 인스턴스에 DB·사용자 `airflow_prod`(`infra/k8s/db-init/airflow-prod-job.yaml`), 시크릿 `rebom/prod/airflow-db`. 운영 DAG 는 EKS 에서만 돌고 늘 켜져 있다(2026-12-11, 처음 정한 대기 방식은 버림).
- 전환: EKS DAG 는 멈춘 채로 등록하고, 전환 날 낮에 k3s 운영 DAG 7개를 멈추면서 EKS 쪽을 켠다(같은 날 두 번 수집하지 않게). 순서·명령은 `infra/k8s/airflow/README.md` "EKS(운영)".
- k3s Airflow 는 T3a ④ 에서 `REBOM_STAGE=dev` 로 바꿔 개발 데이터로만 쓴다(EKS 첫 운영 실행이 성공한 뒤).
- **이 PR 머지 전에** k3s 의 Application 정의를 먼저 바꾼다: `kubectl apply -f infra/k8s/argocd/apps/airflow.yaml`(k3s context). 이 Application 은 사람이 등록한 것이라 레포만 바뀌면 `values-k3s.yaml` 을 읽지 않아, 머지 순간 노드·실행 환경이 빠진다. `ignoreMissingValueFiles` 라 머지 전에 바꿔도 지금 그대로다.

### T4 `infra/common-eks-edge` — CloudFront origin 전환

- `infra/terraform/edge`: VPC origin 을 하나 더(EKS 내부 NLB, `eks_origin.tf`). 웹·API 경로 3개가 어느 origin 으로 갈지는 변수 `web_origin`(`k3s`|`eks`). 두 origin 은 늘 같이 있다.
- NLB 앞단 보안그룹 `rebom-eks-traefik-nlb` 은 테라폼이 만들고(80 은 `CloudFront-VPCOrigins-Service-SG` 에서만), Traefik Service 주석 `aws-load-balancer-security-groups` 로 붙인다. NLB → 파드 규칙은 LB Controller 가 만든다. `loadBalancerSourceRanges`(10.0.0.0/16)는 뺐다.
- 순서: edge apply(`k3s` 그대로) → Traefik 주석이 main 에 반영 → `web_origin=eks` apply. 되돌리기는 `web_origin=k3s` apply. 명령은 `infra/terraform/edge/README.md` "웹 origin 전환".
- 전환 전까지 k3s 가 계속 서비스한다. 전환 뒤 k3s 웹은 터널로만 연다(개발용 공개 주소는 두지 않는다, 개발 서버는 필요할 때만 켬).
- 운영 DAG 는 2026-12-11 에 EKS 로 넘어갔다(k3s 운영 DAG 7개 멈춤, EKS 7개 켬).

### T5 `infra/common-eks-power` — 켜고 끄기

> **2026-12-11 변경 (lemin): 운영도 개발처럼 지금 스케줄러 시간표로 켜고 끈다.** 아래 'RDS 24시간'·'개발 수동 운영'은 하지 않는다.
> - RDS(운영 `rebom` + 개발 `rebom_dev`)는 지금처럼 스케줄러가 켜고 끈다(새벽 02:25~04:00 이후, 평일 08:45~19:00 이후). 꺼진 동안 공개 웹은 DB 오류
> - 끄기 Lambda 는 EKS 운영 Airflow 의 DAG 를 먼저 센다(`infra/common-power-eks-guard`): EKS API exec, access entry 그룹 `rebom:power-guard` + `infra/k8s/power-guard` Role. 그다음 k3s
> - **2026-12-14 변경 (lemin): EKS 노드 그룹도 같은 시간표로 0↔N.** RDS 가 꺼지면 웹·Airflow 도 못 쓰는데 노드만 켜 두면 Airflow 파드가 메타 DB 를 못 찾아 재시작을 반복했다(주말 사이 수백 회). 켜기는 RDS 와 같은 시각(02:25, 평일 08:45), 끄기는 끄기 Lambda 가 RDS 와 함께(`infra/common-power-eks-nodes`). 아래 '온디맨드 노드는 늘 1대 이상'은 하지 않는다
> - 같은 날: 낮 구간의 k3s EC2 켜기도 뺀다(`windows.day.ec2_start = false`). 개발은 사람이 켠다(1절 '개발 환경 전원'). `dev-power stop` 은 RDS 를 끄지 않는다(운영과 같이 쓴다, `-IncludeDb` 로만)

- `infra/terraform/scheduler`: EKS 노드 그룹 `desired_size` 0↔N (`eks:UpdateNodegroupConfig`). 실행 중 DAG 확인은 SSM 대신 EKS API 로.
- **RDS 는 24시간 켜 둔다** (6절 답). 스케줄러의 RDS 시작·중지를 뺀다. db.t4g.micro 상시 약 $15/월.
- EKS 온디맨드 노드는 운영 DAG 때문에 늘 1대 이상 켜 둔다. 끄고 켜는 것은 스팟 노드와 k3s(개발)만. (2026-12-11, Airflow 대기 전환은 없앰)

#### 개발 환경(k3s) 수동 운영 (2026-12-11)

**언제 바꾸나: T3(운영 DAG 가 EKS 에서 돎)와 T4(CloudFront 가 EKS 를 봄)가 끝난 뒤.** 그 전에는 k3s 가 운영 웹·운영 DAG 를 맡고 있어서, 지금 스케줄(새벽 02:40~04:00, 평일 09:00~19:00)을 그대로 둔다.

| 항목 | 바꿀 내용 | 넣는 곳 |
|---|---|---|
| 켜기 | 스케줄러의 EC2·RDS 켜기 스케줄을 없앤다. 사람이 `scripts/infra/dev-power.ps1 start` 로 켠다 | `infra/terraform/scheduler` |
| RDS | **스크립트·스케줄러 어디에서도 RDS 를 끄거나 켜지 않는다.** 운영 DB(`rebom`)와 같은 인스턴스다. 지금 `dev-power stop` 은 RDS 도 끄므로 반드시 뺀다(남겨 두면 개발 끄기가 운영 서비스를 멈춘다) | `scripts/infra/dev-power.*`, scheduler |
| 끄기 (방어) | 끄기 Lambda 만 남긴다. 매일 저녁(예: 20:00부터 30분 간격) 켜져 있으면 끈다. 실행 중인 개발 DAG 가 있으면 기다리고(지금 판단 순서 그대로), 정한 시각(예: 23:00) 뒤에는 그래도 끈다. 주말 포함 매일 | scheduler `windows` |
| 연장 | 늦게까지 써야 할 때: 서버 EC2 태그 `rebom:keep-until=<ISO 시각>` 이 있으면 그 시각까지 끄지 않는다. 최대 24시간(넘는 값은 무시). 지난 태그는 Lambda 가 지운다 | stop Lambda, `dev-power.ps1 keep -Hours N` |
| 알림 | 자동으로 끌 때, 그리고 켜진 지 12시간이 넘었을 때 Slack(출근 요약 `daily_alert` 와 같은 웹훅)에 한 줄 | stop Lambda |
| 최후 방어 | AWS Budgets: `Stage=dev` 태그 비용 월 한도(예: $30)의 80%·100% 에서 메일 | `infra/terraform/scheduler` 또는 비용 폴더 |
| Airflow (k3s) | 시간 스케줄을 끈다: DAG 의 `schedule` 은 `REBOM_STAGE=dev` 면 없음(T3a ②, `dags/pipeline_stage.py`). Asset 연결(`photo_tags`·`text_tags`·`after_tagging`)은 남겨서 손으로 시작한 실행이 뒤 단계를 잇게 한다. `catchup=False`, 새 DAG 는 멈춤(paused)으로 시작 | DAG, `infra/k8s/airflow` values (k3s) |
| 출근 요약 | `daily_alert` 는 EKS(운영)에서만 돈다. 개발은 켜져 있을 때만이라 시간 알림이 의미 없다 | DAG 스케줄 env |

- 켜고 바로 쓰려면 `dev-power.ps1 start` 가 끝난 뒤 `dev-tunnel.ps1`. 켜는 데 2~3분(EC2·k3s·Airflow 기동).
- 개발 데이터가 필요하면 켠 뒤 '개발 데이터 복사'(T3a)를 손으로 돌린다.
- 운영 EKS 쪽 전원(스팟 노드 0↔1)은 이 표와 따로 둔다.

## 4. 확인(각 PR 공통)

- `terraform fmt -check -recursive infra/terraform`, 바뀐 폴더 `terraform init` + `validate` + `plan` (AWS 로그인 필요).
- 매니페스트: `kubectl kustomize infra/k8s/<앱>` 로 렌더링 확인, `helm template` 으로 values 확인.
- `pytest` (파이썬 코드를 바꾼 PR 만).
- PR 본문 '확인한 것'에는 실제로 실행한 명령과 결과만 적는다.

## 5. 끝났을 때 보고할 것

- 바뀐 파일, `plan` 요약(추가·변경·삭제 수), 사람이 실행할 `apply` 명령(폴더 포함).
- 2절 보안 조건 중 이번 PR 에서 강제한 번호.

## 6. 시작 전에 사람에게 확인할 것 (2026-12-10 답 반영: 1절 표)

1. 클러스터 이름·Stage 태그: 기본 `rebom-eks`, `Stage = prod`. 다르게 할지. > 동일하게
2. Kubernetes 버전: 기본 `1.36`. apply 전에 `aws eks describe-cluster-versions --profile rebom --region ap-northeast-2 --query "clusterVersions[?versionStatus=='STANDARD_SUPPORT'].clusterVersion"` 로 표준 지원인지 확인. > 1.36
3. kubectl 을 쓸 사람의 IAM 역할: 기본 `rebom-admin` 만 클러스터 관리자. `rebom-developer` 에 읽기 권한을 줄지. > 둘다 쓰기 권한
4. 운영 전환 뒤 k3s 개발 Airflow 의 DAG 를 멈출지(같은 S3·RDS 에 쓰므로 둘 다 돌면 수집이 두 번 된다). T3 전에 정한다. > ~~airflow dag는 k3s에서 (꺼져있을 때만 eks에서)~~ → 2026-12-11 변경: 운영 DAG 는 EKS, k3s 는 개발 데이터로 (6번)
5. RDS 전원 스케줄(T5): 운영 서비스 시간에 맞춰 바꿀지, 운영 RDS 를 따로 둘지. > 운영 서비스 시간에 맞추기(24시간) → 2026-12-11 변경: 운영도 지금 스케줄러 시간표대로 켜고 끈다(T5 첫 단락)
6. (2026-12-11 추가, T3 전) 운영이 `main` 인데 DAG 는 k3s(`develop`) 우선이다. (가) k3s Airflow 도 운영 DAG 만큼은 `main` 을 받는다 (나) 운영 DAG 는 EKS 가 늘 돌리고 k3s 는 prod 에 쓰지 않는다 (다) 지금대로 둔다(운영 데이터는 `develop` 코드가 만든다). > 개발·운영 데이터를 완전히 나눈다. 운영 DAG 는 EKS(`main`), k3s 는 개발 데이터. RDS 는 인스턴스 하나에 데이터베이스 `rebom`/`rebom_dev` 로 나누고, 시크릿 이름을 `rebom/<stage>/...` 로 맞춘다 (T3a)
