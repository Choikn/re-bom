# re-bom 철거 전 백업 (사람이 실행). AWS 에는 읽기만 한다(시작·삭제·수정 없음).
#
# 하는 일
#   0) 목록: 버킷 크기·객체 수, RDS 상태, ECR 이미지, Glue 테이블, 시크릿 이름  -> <Dest>\inventory\
#   1) S3:  rebom-data-<계정>, rebom-tfstate-<계정> 현재 버전 전부를 aws s3 sync  -> <Dest>\s3\<버킷>\
#   2) RDS: SSM 터널(127.0.0.1:15432) 뒤에서 Docker 의 postgres:18 이미지로 pg_dump  -> <Dest>\rds\
#           DB 마다 custom 형식(-Fc) 1개 + 역할 정의(globals, 비밀번호 제외)
#   3) Glue: 테이블 정의 JSON  -> <Dest>\glue\  (Iceberg 메타데이터 파일 자체는 1)의 S3 백업에 들어 있다)
#
# 먼저 할 것
#   - aws login --profile rebom
#   - RDS 가 켜져 있어야 한다(스케줄러가 밤에 끈다). 꺼져 있으면 사람이:
#       aws rds start-db-instance --db-instance-identifier rebom-dev-pg --profile rebom --region ap-northeast-2
#   - 터널이 거치는 k3s 서버 EC2 가 켜져 있어야 한다. 다른 창에서 터널을 켠다(이 스크립트가 출력해 준다).
#   - Docker Desktop 실행 중
#
# 예
#   .\scripts\teardown\backup.ps1 -Dest D:\rebom-backup                 # 전부
#   .\scripts\teardown\backup.ps1 -Dest D:\rebom-backup -Only inventory # 크기만 먼저 보기
#   .\scripts\teardown\backup.ps1 -Dest D:\rebom-backup -Only s3,rds

param(
    [Parameter(Mandatory = $true)][string]$Dest,
    [string[]]$Only = @("inventory", "s3", "rds", "glue"),
    [string]$Profile = "rebom",
    [string]$Region = "ap-northeast-2",
    [string]$AccountId = "559987919299",
    [string]$DbIdentifier = "rebom-dev-pg",
    [string[]]$Databases = @("rebom", "rebom_dev", "airflow", "airflow_prod"),
    [int]$TunnelPort = 15432,
    [string]$PgImage = "postgres:18",
    # 데이터 버킷에서 받지 않는 경로: 테스트·실험·임시 파일, Athena 쿼리 결과, 개발(k3s) Airflow 로그.
    # 모두 받으려면 -SkipPrefixes @()
    [string[]]$SkipPrefixes = @(
        "gold/_test/", "gold/_work_test/", "gold/image_embedding_canary/", "gold/iceberg/gold_embedding_canary",
        "ops/test/", "bench_tmp/", "Unsaved/", "rebom-athena-results/", "logs/airflow/")
)

$ErrorActionPreference = "Stop"
$aws = @("--profile", $Profile, "--region", $Region)
$buckets = @("rebom-data-$AccountId", "rebom-tfstate-$AccountId")
$stamp = Get-Date -Format "yyyyMMdd-HHmm"
New-Item -ItemType Directory -Force $Dest | Out-Null
$Dest = (Resolve-Path $Dest).Path

function Invoke-Aws { aws @args @aws; if ($LASTEXITCODE -ne 0) { throw "aws $($args -join ' ') 실패" } }

# --- 0) 목록 -------------------------------------------------------------
if ($Only -contains "inventory") {
    $inv = Join-Path $Dest "inventory"; New-Item -ItemType Directory -Force $inv | Out-Null
    Write-Host "== 0) 목록 -> $inv"
    Invoke-Aws sts get-caller-identity --output json | Out-File "$inv\caller.json" -Encoding utf8

    foreach ($b in $buckets) {
        # 현재 버전 크기(sync 로 받을 양). 이전 버전(versioning)은 받지 않는다.
        $sum = aws s3 ls "s3://$b" --recursive --summarize @aws | Select-Object -Last 2
        "$b`n$($sum -join "`n")`n" | Tee-Object -FilePath "$inv\s3_sizes.txt" -Append
        # 최상위 경로별(bronze/ silver/ gold/ images/ state/ ops/ ...) 객체 수
        aws s3 ls "s3://$b/" @aws | Out-File "$inv\s3_top_$b.txt" -Encoding utf8
    }
    Invoke-Aws rds describe-db-instances --db-instance-identifier $DbIdentifier `
        --query "DBInstances[0].{Status:DBInstanceStatus,Engine:EngineVersion,StorageGB:AllocatedStorage,Endpoint:Endpoint.Address,Secret:MasterUserSecret.SecretArn}" --output json |
        Tee-Object -FilePath "$inv\rds.json"
    Invoke-Aws rds describe-db-snapshots --db-instance-identifier $DbIdentifier --query "DBSnapshots[].{Id:DBSnapshotIdentifier,Type:SnapshotType,Created:SnapshotCreateTime,GB:AllocatedStorage}" --output table |
        Out-File "$inv\rds_snapshots.txt" -Encoding utf8
    Invoke-Aws ecr describe-repositories --query "repositories[].repositoryName" --output json | Out-File "$inv\ecr_repos.json" -Encoding utf8
    Invoke-Aws secretsmanager list-secrets --query "SecretList[].Name" --output json | Out-File "$inv\secret_names.json" -Encoding utf8  # 이름만, 값은 받지 않는다
    Invoke-Aws glue get-databases --query "DatabaseList[].Name" --output json | Out-File "$inv\glue_databases.json" -Encoding utf8
    Invoke-Aws ec2 describe-volumes --filters "Name=status,Values=available" --query "Volumes[].{Id:VolumeId,GB:Size,Tags:Tags}" --output json | Out-File "$inv\ebs_unattached.json" -Encoding utf8
    Write-Host "목록 끝. s3_sizes.txt 의 Total Size 로 디스크 여유를 확인한다."
}

# --- 1) S3 ---------------------------------------------------------------
if ($Only -contains "s3") {
    foreach ($b in $buckets) {
        $to = Join-Path $Dest "s3\$b"; New-Item -ItemType Directory -Force $to | Out-Null
        Write-Host "== 1) S3 sync s3://$b -> $to  (다시 돌리면 받은 것은 건너뜀)"
        # Windows 경로에 못 쓰는 문자(: * ? " < > |)가 든 키(Airflow run_id 의 시각 등)는 sync 에서 빼고 아래에서 따로 받는다
        $bad = @("*:*", "*[*]*", "*[?]*", "*`"*", "*<*", "*>*", "*|*")
        $skip = if ($b -like "rebom-data-*") { $SkipPrefixes } else { @() }
        $excl = ($bad + ($skip | ForEach-Object { "$_*" })) | ForEach-Object { "--exclude"; $_ }
        aws s3 sync "s3://$b" $to --only-show-errors @excl @aws
        if ($LASTEXITCODE -ne 0) { throw "s3 sync $b 실패. 다시 실행하면 이어서 받는다." }

        $keys = aws s3api list-objects-v2 --bucket $b --query "Contents[].Key" --output json @aws | ConvertFrom-Json
        $keys = @($keys | Where-Object { $k = $_; -not ($skip | Where-Object { $k.StartsWith($_) }) })
        $odd = @($keys | Where-Object { $_ -match '[:*?"<>|]' })
        if ($odd.Count -gt 0) {
            # 문자를 _ 로 바꾼 이름으로 받고, 원래 키와의 대응표를 남긴다(되올릴 때 이 표로 원래 키를 쓴다)
            $map = Join-Path $Dest "s3\_renamed_$b.tsv"
            "original_key`tlocal_path" | Out-File $map -Encoding utf8
            Write-Host "   이름을 바꿔 받을 키 $($odd.Count)개 -> $map"
            foreach ($key in $odd) {
                $rel = ($key -replace '[:*?"<>|]', '_')
                $dst = Join-Path $to ($rel -replace '/', '\')
                "$key`t$rel" | Out-File $map -Append -Encoding utf8
                if (Test-Path -LiteralPath $dst) { continue }
                aws s3 cp "s3://$b/$key" $dst --only-show-errors @aws
                if ($LASTEXITCODE -ne 0) { throw "s3 cp $key 실패. 다시 실행하면 이어서 받는다." }
            }
        }
        # 건수 대조 (폴더 표시용 0바이트 객체 "…/" 는 파일이 안 생기므로 뺀다)
        $remote = @($keys | Where-Object { -not $_.EndsWith("/") }).Count
        $local = (Get-ChildItem -LiteralPath $to -Recurse -File | Measure-Object).Count
        "$b remote=$remote local=$local" | Tee-Object -FilePath (Join-Path $Dest "s3\_count_check.txt") -Append
        if ($remote -ne $local) { Write-Warning "$b 객체 수가 다르다. 다시 실행하면 빠진 것만 받는다." }
    }
}

# --- 2) RDS --------------------------------------------------------------
if ($Only -contains "rds") {
    $out = Join-Path $Dest "rds"; New-Item -ItemType Directory -Force $out | Out-Null
    $db = aws rds describe-db-instances --db-instance-identifier $DbIdentifier @aws --output json | ConvertFrom-Json
    $inst = $db.DBInstances[0]
    if ($inst.DBInstanceStatus -ne "available") { throw "RDS 상태가 $($inst.DBInstanceStatus). 켜고(start-db-instance) available 이 된 뒤 다시 실행한다." }
    $ep = $inst.Endpoint.Address
    $server = (aws ec2 describe-instances @aws --filters "Name=tag:Name,Values=rebom-dev-k3s-server" "Name=instance-state-name,Values=running" --query "Reservations[].Instances[].InstanceId" --output text).Trim()

    $listening = Test-NetConnection 127.0.0.1 -Port $TunnelPort -InformationLevel Quiet -WarningAction SilentlyContinue
    if (-not $listening) {
        Write-Host "터널이 없다. 다른 PowerShell 창에서 아래를 켜 두고 다시 실행한다 (서버 ID 가 비었으면 EC2 를 먼저 켠다):"
        Write-Host "aws ssm start-session --profile $Profile --region $Region --target $server --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters `"host=$ep,portNumber=5432,localPortNumber=$TunnelPort`""
        exit 1
    }

    # 마스터 사용자(rds!db-...)로 받는다. 값은 화면·파일에 남기지 않는다.
    $m = aws secretsmanager get-secret-value --secret-id $inst.MasterUserSecret.SecretArn @aws --query SecretString --output text | ConvertFrom-Json
    $envArgs = @("-e", "PGPASSWORD=$($m.password)", "-e", "PGSSLMODE=require", "-e", "PGHOST=host.docker.internal", "-e", "PGPORT=$TunnelPort", "-e", "PGUSER=$($m.username)")
    $mount = @("-v", "${out}:/backup")
    try {
        Write-Host "== 2) RDS -> $out"
        docker run --rm @envArgs $PgImage psql -d postgres -Atc "select datname, pg_size_pretty(pg_database_size(datname)) from pg_database where not datistemplate order by 1" |
            Tee-Object -FilePath "$out\databases_$stamp.txt"
        docker run --rm @envArgs @mount $PgImage pg_dumpall --globals-only --no-role-passwords -f "/backup/globals_$stamp.sql"
        if ($LASTEXITCODE -ne 0) { throw "globals 실패" }
        foreach ($d in $Databases) {
            Write-Host "   pg_dump $d"
            docker run --rm @envArgs @mount $PgImage pg_dump -d $d -Fc --no-owner --no-privileges -f "/backup/${d}_$stamp.dump"
            if ($LASTEXITCODE -ne 0) { throw "pg_dump $d 실패 (DB 이름이 없으면 -Databases 에서 뺀다)" }
            # 덤프가 읽히는지 확인: 목록이 나오면 정상
            $n = (docker run --rm @mount $PgImage pg_restore -l "/backup/${d}_$stamp.dump" | Measure-Object -Line).Lines
            "$d toc_entries=$n" | Tee-Object -FilePath "$out\_check_$stamp.txt" -Append
        }
    }
    finally { Remove-Variable m, envArgs -ErrorAction SilentlyContinue }
}

# --- 3) Glue 테이블 정의 -------------------------------------------------
if ($Only -contains "glue") {
    $g = Join-Path $Dest "glue"; New-Item -ItemType Directory -Force $g | Out-Null
    $dbs = aws glue get-databases @aws --query "DatabaseList[].Name" --output json | ConvertFrom-Json
    foreach ($d in $dbs) {
        Write-Host "== 3) Glue $d"
        aws glue get-tables --database-name $d @aws --output json | Out-File "$g\$d.json" -Encoding utf8
    }
}

Write-Host "끝. $Dest"
