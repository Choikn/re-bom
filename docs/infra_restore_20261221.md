# re-bom 인프라 다시 켜기 (롤백 가이드)

2026-12-20 에 re-bom AWS 인프라(계정 559987919299)를 전부 철거했다. 이 문서는 같은 구성을 다시 만들고 데이터를 되살리는 순서다. 철거 스크립트와 자세한 철거 순서는 `scripts/teardown/README.md`.

## 1. 철거 결과 (2026-12-20)

- 9개 모듈 모두 destroy, 상태 파일의 관리 리소스 0개 확인 뒤 `rebom-tfstate-559987919299` 버킷까지 삭제했다.
- RDS 최종 스냅샷·자동 백업은 남기지 않았다. ECR 이미지는 CI/CD 로 다시 만든다.
- 시크릿 `rebom/*` 는 7일 복구 기간을 두고 삭제했다(12/25 쯤 완전 삭제).
- `rebom` 프로필(역할 `rebom-admin`)은 access 와 함께 사라졌다. 계정에는 `rebom-full`(AccountFullAccessRole)로 들어간다.
- 로컬 백업: `C:\rebom-backup` (RDS 덤프, S3 운영 경로, Glue 정의, tfstate 사본).

## 2. 다시 켜기

`teardown` 변수는 기본값이 `false` 라 그대로 두면 평소 보호(삭제 보호, 최종 스냅샷, `force_destroy`/`force_delete` 끔)가 켜진 상태로 만들어진다. 되돌릴 코드는 없다.

### 2.1 상태 버킷은 손으로 먼저 만든다 (이름도 바꾼다)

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

### 2.2 적용 순서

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

### 2.3 테라폼 밖에서 다시 할 것

- Secrets Manager `rebom/*` (DB 접속, Gemini·Jev·카카오·data.go.kr·Slack 키). 이름 목록은 백업 `inventory/secret_names.json`, 만드는 법은 `infra/terraform/database/README.md` 등. 값은 백업에 없다.
- Glue DB `rebom_gold`·`rebom_silver` 는 파이프라인이 처음 쓸 때 만든다.

### 2.4 데이터 되살리기

- RDS: `pg_restore -d <DB> --no-owner <백업>\rds\<DB>_*.dump` (먼저 `CREATE EXTENSION vector;`). 역할은 `globals_*.sql` 참고(비밀번호는 없음).
- S3: 백업 폴더를 새 데이터 버킷에 `aws s3 sync` 로 올린다. Windows 에서 `:` 등을 `_` 로 바꿔 받은 파일은 `s3\_renamed_rebom-data-*.tsv` 의 원래 키로 올린다.
- 사진: 입양이 끝난 동물 사진은 복구에 필요 없어서, 수집 DAG 를 다시 돌려 그 시점 공고의 사진을 공공 API 에서 새로 받는다.
