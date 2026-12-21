# re-bom AWS 철거 (계정 559987919299, ap-northeast-2)

모든 삭제·`terraform apply`·`destroy`·`kubectl delete` 는 **사람이** 실행한다. 이 폴더의 스크립트는 명령을 만들어 주거나 읽기만 한다.

## 1. 백업 (`backup.ps1`)

| 대상 | 방법 | 결과 |
|---|---|---|
| S3 `rebom-data-559987919299` (bronze/ silver/ gold/ images/ state/ ops/ Iceberg 메타데이터 포함) | `aws s3 sync` (현재 버전만) | `<Dest>\s3\rebom-data-...\` |
| S3 `rebom-tfstate-559987919299` (테라폼 상태) | `aws s3 sync` | `<Dest>\s3\rebom-tfstate-...\` |
| RDS `rebom-dev-pg` (PostgreSQL 18, DB `rebom`·`rebom_dev`·`airflow`, pgvector) | SSM 포트포워딩(127.0.0.1:15432) + Docker `postgres:18` 의 `pg_dump -Fc`, 역할은 `pg_dumpall --globals-only --no-role-passwords` | `<Dest>\rds\*.dump`, `globals_*.sql` |
| Glue 카탈로그(`rebom_gold` 등) 테이블 정의 | `aws glue get-tables` JSON | `<Dest>\glue\` |

```powershell
aws login --profile rebom
.\scripts\teardown\backup.ps1 -Dest D:\rebom-backup -Only inventory   # 크기 먼저
.\scripts\teardown\backup.ps1 -Dest D:\rebom-backup -Only s3,glue
# RDS: DB 와 k3s 서버 EC2 를 켜고, 다른 창에서 터널을 켠 뒤
.\scripts\teardown\backup.ps1 -Dest D:\rebom-backup -Only rds
```

- 로컬에 PostgreSQL 클라이언트가 없어서 Docker 이미지를 쓴다. 서버가 18 이라 `pg_dump` 도 18 이어야 한다.
- 되살리기: `pg_restore -d <새DB> --no-owner <파일>.dump` (먼저 `CREATE EXTENSION vector;` 가 되는 PostgreSQL 에).
- Iceberg 테이블은 S3 파일(데이터+메타데이터)을 받아 두면 다른 카탈로그에 `register_table` 로 다시 붙일 수 있다. Glue JSON 은 위치 확인용.
- 받지 않는 것: S3 이전 버전(versioning), ECR 이미지(git 으로 다시 빌드), 시크릿 값(이름만 목록에 남김), CloudWatch 로그.

## 2. 철거 순서 (초안, 백업 확인 뒤 확정)

`terraform_remote_state` 의존: compute→network, database→network·compute, eks→network·database, edge→network·compute·storage(+EKS NLB), scheduler→compute·database. 읽는 쪽부터 지운다.

0. **멈추기**: Airflow DAG 정지, GitHub Actions 배포 워크플로 끄기, ArgoCD 자동 동기화 끄기(안 끄면 지운 것을 다시 만든다).
1. `scheduler` destroy — 밤중에 EC2·RDS·EKS 노드를 다시 켜지 않게.
2. `edge` 1단계 — CloudFront 배포·VPC origin 만 `-target` 으로 destroy (배포 비활성화에 15분 안팎).
3. EKS 안에서 Traefik Service(LoadBalancer) 삭제 → LB Controller 가 NLB 를 지운다. NLB 가 없어지면 `edge` 2단계: 남은 보안그룹 `-target` destroy (data `aws_lb` 를 읽지 않게).
4. `eks` destroy. 끝나고 남은 EBS(PVC)·LB Controller 보안그룹 확인.
5. `database`: `deletion_protection = false` 로 apply → destroy. **결정 필요**: 마지막 스냅샷(`rebom-dev-pg-final`)을 남길지. 남기면 월 저장 요금. `delete_automated_backups = false` 라 자동 백업도 보존 기간 동안 남는다.
6. `compute` destroy (k3s EC2, SSM 파라미터).
7. `storage`: 버전 관리 버킷이라 `aws s3 rm` 으로는 안 비워진다. `force_destroy = true` 로 apply → destroy.
8. `registry`: ECR `force_delete = true` 로 apply → destroy (GitHub OIDC 역할도 같이 사라짐).
9. `access` destroy (Identity Center 역할·권한, 계정 078870416465 쪽 포함).
10. `network` destroy (VPC). 실패하면 남은 ENI·보안그룹을 찾아본다.
11. 테라폼 밖 잔여물: Secrets Manager `rebom/*`, Glue DB(`rebom_gold` 등), Athena 결과·워크그룹, CloudWatch 로그 그룹, RDS 스냅샷·보존 자동 백업, 분리된 EBS.
12. 마지막으로 `rebom-tfstate-559987919299` 버킷(버전 포함) 비우고 삭제. 이 뒤로는 테라폼을 쓸 수 없다.

## 3. 철거 결과 (2026-12-20)

- 9개 모듈 모두 destroy, 상태 파일의 관리 리소스 0개 확인 뒤 `rebom-tfstate-559987919299` 버킷까지 삭제했다.
- RDS 최종 스냅샷·자동 백업은 남기지 않았다. ECR 이미지는 CI/CD 로 다시 만든다.
- 시크릿 `rebom/*` 는 7일 복구 기간을 두고 삭제했다(12/25 쯤 완전 삭제).
- `rebom` 프로필(역할 `rebom-admin`)은 access 와 함께 사라졌다. 계정에는 `rebom-full`(AccountFullAccessRole)로 들어간다.
- 로컬 백업: `C:\rebom-backup` (RDS 덤프, S3 운영 경로, Glue 정의, tfstate 사본).

## 4. 다시 켜기

`teardown` 변수는 기본값이 `false` 라 그대로 두면 평소 보호(삭제 보호, 최종 스냅샷, `force_destroy`/`force_delete` 끔)가 켜진 상태로 만들어진다. 되돌릴 코드는 없다.

### 4.1 상태 버킷은 손으로 먼저 만든다 (이름도 바꾼다)

테라폼 상태 버킷은 테라폼이 만들지 않는다. 옛 버킷 `rebom-tfstate-559987919299` 는 지웠으므로 **새 이름**으로 만든다
(S3 버킷 이름은 전 세계에서 하나라, 지운 이름은 한동안 다시 못 쓰거나 남이 가져갈 수 있다).

```powershell
$b = "rebom-tfstate-559987919299-v2"   # 예시. 새 이름
aws s3api create-bucket --bucket $b --region ap-northeast-2 --create-bucket-configuration LocationConstraint=ap-northeast-2 --profile rebom-full
aws s3api put-bucket-versioning --bucket $b --versioning-configuration Status=Enabled --profile rebom-full
aws s3api put-public-access-block --bucket $b --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true --profile rebom-full
aws s3api put-bucket-encryption --bucket $b --server-side-encryption-configuration '{\"Rules\":[{\"ApplyServerSideEncryptionByDefault\":{\"SSEAlgorithm\":\"AES256\"}}]}' --profile rebom-full
```

그다음 **옛 버킷 이름이 적힌 곳을 모두 새 이름으로 바꾼다** (2026-12 기준 14곳):
- 모든 모듈의 `backend.tf` 의 `bucket` (9곳)
- `terraform_remote_state` 의 `bucket`: `compute/network.tf`, `database/network.tf`, `eks/network.tf`, `edge/network.tf`, `scheduler/targets.tf`
- 찾기: `git grep -n "rebom-tfstate-559987919299" infra/terraform`
- 문서(README 의 "상태 파일:" 줄)도 같이 고친다.

`backend.tf` 의 `profile = "rebom"` 은 access 모듈이 `rebom-admin` 역할을 다시 만들기 전까지 쓸 수 없다. 처음에는 `terraform init -backend-config=profile=rebom-full` 로 하고 `-var profile=rebom-full` 을 준다(access 는 `workload_profile`·`identity_profile`).

### 4.2 적용 순서

`terraform_remote_state` 로 읽는 쪽이 나중이다.

1. `access` (rebom-admin/developer 역할. 이후 `rebom` 프로필 다시 사용 가능)
2. `network`
3. `compute` (k3s EC2)
4. `database` → README 의 "DB·사용자 만들기", pgvector, `python -m rebom.common.migrate apply --by <이름>`
5. `storage` — `terraform.tfvars` 의 `images_cdn_distribution_arn` 은 **비워 두고** 먼저 apply (옛 CloudFront 를 가리킨다)
6. `registry` → CI/CD 로 이미지 다시 빌드·푸시
7. `eks` → ArgoCD 앱(LB Controller → Traefik → rebom-web, airflow) 다시 등록. Traefik NLB 가 생긴 뒤에
8. `edge` → 출력 `distribution_arn` 을 storage 의 `images_cdn_distribution_arn` 에 넣고 storage 다시 apply
9. `scheduler`

### 4.3 테라폼 밖에서 다시 할 것

- Secrets Manager `rebom/*` (DB 접속, Gemini·Jev·카카오·data.go.kr·Slack 키). 이름 목록은 백업 `inventory/secret_names.json`, 만드는 법은 `infra/terraform/database/README.md` 등. 값은 백업에 없다.
- Glue DB `rebom_gold`·`rebom_silver` 는 파이프라인이 처음 쓸 때 만든다.

### 4.4 데이터 되살리기

- RDS: `pg_restore -d <DB> --no-owner <백업>\rds\<DB>_*.dump` (먼저 `CREATE EXTENSION vector;`). 역할은 `globals_*.sql` 참고(비밀번호는 없음).
- S3: 백업 폴더를 새 데이터 버킷에 `aws s3 sync` 로 올린다. Windows 에서 `:` 등을 `_` 로 바꿔 받은 파일은 `s3\_renamed_rebom-data-*.tsv` 의 원래 키로 올린다.
- 사진: 입양이 끝난 동물 사진은 복구에 필요 없어서, 수집 DAG 를 다시 돌려 그 시점 공고의 사진을 공공 API 에서 새로 받는다.
