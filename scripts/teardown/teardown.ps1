# re-bom AWS 철거 (사람이 실행). 단계마다 하나씩 실행하고, 지우기 전에 이름을 직접 입력해 확인한다.
# 순서와 이유는 같은 폴더 README.md. 백업(backup.ps1)이 끝난 뒤에만 쓴다.
#
#   .\scripts\teardown\teardown.ps1 -List                           # 단계 목록
#   .\scripts\teardown\teardown.ps1 -Step 1 -Plan                   # 지울 것만 보기 (terraform plan -destroy, 읽기 전용)
#   .\scripts\teardown\teardown.ps1 -Step 1 -BackupDir D:\rebom-backup   # 실제 실행
#
# 결정 사항 (2026-12-18): RDS 최종 스냅샷·자동 백업 남기지 않음, ECR 이미지 백업 안 함.
# 프로필: 1~11 단계는 rebom(rebom-admin 역할). 12 단계(access)가 rebom-admin 역할 자체를 지우므로
#         12·13 단계는 테라폼 밖의 rebom-full(AccountFullAccessRole)로 한다. 둘 다 aws login 해 둔다.

param(
    [int]$Step = -1,
    [switch]$Plan,
    [switch]$List,
    [string]$BackupDir,
    [string]$Profile = "rebom",
    [string]$FullProfile = "rebom-full",
    [string]$IdentityProfile = "rebom-identity",
    [string]$Region = "ap-northeast-2",
    [string]$AccountId = "559987919299",
    [string]$KubeContext = "rebom-eks"
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
$tf = Join-Path $root "infra\terraform"
$dataBucket = "rebom-data-$AccountId"
$stateBucket = "rebom-tfstate-$AccountId"

$steps = [ordered]@{
    1  = "scheduler  destroy (밤에 EC2·RDS·EKS 를 다시 켜지 않게)"
    2  = "edge 1/2   CloudFront 배포·VPC origin·OAC destroy"
    3  = "EKS 앱     ArgoCD 앱 삭제 -> Traefik NLB 삭제 대기 -> edge 2/2 NLB 보안그룹 destroy"
    4  = "eks        destroy"
    5  = "database   보호 해제 apply(teardown=true) -> destroy (최종 스냅샷 없음)"
    6  = "compute    destroy (k3s EC2)"
    7  = "storage    force_destroy apply(teardown=true) -> destroy (모든 객체·버전 삭제)"
    8  = "registry   force_delete apply(teardown=true) -> destroy (ECR·GitHub OIDC)"
    9  = "network    destroy (VPC)"
    10 = "잔여물     목록: 시크릿·Glue·로그 그룹·스냅샷·EBS·보안그룹 (지울 때마다 확인)"
    11 = "점검       테라폼 상태가 모두 비었는지 확인"
    12 = "access     destroy ($FullProfile 로. rebom-admin/developer 역할 삭제)"
    13 = "tfstate    $stateBucket 비우고(모든 버전) 삭제 ($FullProfile 로)"
}

if ($List -or $Step -lt 0) { $steps.GetEnumerator() | ForEach-Object { "{0,2}. {1}" -f $_.Key, $_.Value }; return }
if (-not $steps.Contains($Step)) { throw "단계는 1~13" }
Write-Host "== $Step. $($steps[$Step])" -ForegroundColor Cyan

function Confirm-Name([string]$name) {
    if ($Plan) { return $false }
    $answer = Read-Host "되돌릴 수 없다. 계속하려면 '$name' 을 입력"
    if ($answer -ne $name) { throw "취소함" }
    return $true
}

function Invoke-Tf([string]$module, [string[]]$tfArgs) {
    Write-Host "> terraform -chdir=$module $($tfArgs -join ' ')" -ForegroundColor DarkGray
    terraform "-chdir=$(Join-Path $tf $module)" @tfArgs
    if ($LASTEXITCODE -ne 0) { throw "terraform $module $($tfArgs[0]) 실패" }
}

# 모듈 하나를 지운다. -Plan 이면 plan -destroy 만.
function Remove-Module([string]$module, [string[]]$extra = @(), [string[]]$targets = @(), [switch]$Unprotect) {
    $t = $targets | ForEach-Object { "-target=$_" }
    Invoke-Tf $module @("init", "-input=false")
    if ($Unprotect) {
        # 보호만 푸는 apply. 바뀌는 것이 deletion_protection·force_destroy 같은 설정뿐인지 plan 에서 본다.
        if ($Plan) { Invoke-Tf $module (@("plan", "-var", "teardown=true") + $extra) }
        elseif (Confirm-Name "$module-unprotect") { Invoke-Tf $module (@("apply", "-var", "teardown=true") + $extra) }
        $extra = @("-var", "teardown=true") + $extra
    }
    if ($Plan) { Invoke-Tf $module (@("plan", "-destroy") + $extra + $t); return }
    if (Confirm-Name $module) { Invoke-Tf $module (@("destroy") + $extra + $t) }
}

function Test-Backup {
    if ($Plan) { return }
    if (-not $BackupDir) { throw "-BackupDir 를 준다 (backup.ps1 의 -Dest)" }
    $dumps = Get-ChildItem (Join-Path $BackupDir "rds") -Filter *.dump -ErrorAction SilentlyContinue
    $s3 = Test-Path (Join-Path $BackupDir "s3\$dataBucket")
    if (-not $dumps -or -not $s3) { throw "백업이 없다: rds\*.dump 와 s3\$dataBucket 를 확인한다" }
    Write-Host "백업 확인: dump $($dumps.Count)개, s3 폴더 있음"
}

$aws = @("--profile", $Profile, "--region", $Region)
$k = @("--context", $KubeContext)

switch ($Step) {
    1 { Test-Backup; Remove-Module "scheduler" }

    2 {
        Test-Backup
        Remove-Module "edge" -targets @(
            "aws_cloudfront_distribution.web",
            "aws_cloudfront_vpc_origin.server",
            "aws_cloudfront_vpc_origin.eks",
            "aws_cloudfront_origin_access_control.images",
            "aws_vpc_security_group_ingress_rule.server_http_from_cloudfront")
    }

    3 {
        # ArgoCD 앱은 루트 앱 없이 직접 등록돼 있고 resources-finalizer 가 있어서, 앱을 지우면 리소스도 지워진다.
        # LB Controller 앱은 NLB 가 지워질 때까지 남겨 둔다(그래야 NLB 를 지운다).
        kubectl @k get applications -n argocd
        if ($Plan) {
            aws elbv2 describe-load-balancers --names rebom-eks-traefik @aws --query "LoadBalancers[].LoadBalancerArn" --output text
            Invoke-Tf "edge" @("init", "-input=false")
            Invoke-Tf "edge" @("plan", "-destroy", "-target=aws_vpc_security_group_ingress_rule.eks_nlb_http_from_cloudfront", "-target=aws_vpc_security_group_egress_rule.eks_nlb_to_vpc", "-target=aws_security_group.eks_nlb")
            return
        }
        if (Confirm-Name "eks-apps") {
            foreach ($app in @("rebom-web", "airflow", "traefik")) {
                kubectl @k -n argocd delete application $app --ignore-not-found --wait=true --timeout=10m
            }
            # StatefulSet PVC 는 앱을 지워도 남는다. EBS 가 고아가 되지 않게 지운다(reclaimPolicy Delete).
            kubectl @k delete pvc --all -n airflow --ignore-not-found
            Write-Host "NLB 삭제 대기..."
            for ($i = 0; $i -lt 60; $i++) {
                $lb = aws elbv2 describe-load-balancers --names rebom-eks-traefik @aws --query "LoadBalancers[0].LoadBalancerArn" --output text 2>$null
                if ($LASTEXITCODE -ne 0 -or -not $lb -or $lb -eq "None") { break }
                Start-Sleep 20
            }
            if ($i -ge 60) { throw "NLB 가 20분 안에 안 지워졌다. kubectl -n traefik get svc 와 LB Controller 로그를 본다" }
            kubectl @k -n argocd delete application aws-load-balancer-controller --ignore-not-found --wait=true --timeout=5m
            # data "aws_lb" 를 읽지 않도록 보안그룹과 규칙만 target 으로 지운다
            Invoke-Tf "edge" @("destroy", "-auto-approve", "-target=aws_vpc_security_group_ingress_rule.eks_nlb_http_from_cloudfront", "-target=aws_vpc_security_group_egress_rule.eks_nlb_to_vpc", "-target=aws_security_group.eks_nlb")
            Write-Host "edge 남은 리소스(비어야 함):"; terraform "-chdir=$(Join-Path $tf 'edge')" state list | Where-Object { $_ -notmatch '^data\.' }
        }
    }

    4 { Test-Backup; Remove-Module "eks" }

    5 {
        Test-Backup
        $st = aws rds describe-db-instances --db-instance-identifier rebom-dev-pg @aws --query "DBInstances[0].DBInstanceStatus" --output text
        if ($st -ne "available") { throw "RDS 상태 $st. 보호 해제(modify)는 available 에서만 된다: aws rds start-db-instance --db-instance-identifier rebom-dev-pg --profile $Profile" }
        Remove-Module "database" -Unprotect
    }

    6 { Test-Backup; Remove-Module "compute" }

    7 { Test-Backup; Remove-Module "storage" -Unprotect }   # 객체가 많으면 destroy 가 오래 걸린다

    8 { Remove-Module "registry" -Unprotect }

    9 { Remove-Module "network" }

    10 {
        # 테라폼 밖에서 생긴 것들. 목록을 보이고, 항목마다 확인받고 지운다.
        $secrets = aws secretsmanager list-secrets @aws --query "SecretList[?starts_with(Name,'rebom/')].Name" --output text
        $glue = aws glue get-databases @aws --query "DatabaseList[?starts_with(Name,'rebom_')].Name" --output text
        $logs = aws logs describe-log-groups @aws --query "logGroups[?contains(logGroupName,'rebom')].logGroupName" --output text
        $snaps = aws rds describe-db-snapshots --db-instance-identifier rebom-dev-pg @aws --query "DBSnapshots[?SnapshotType=='manual'].DBSnapshotIdentifier" --output text
        $autob = aws rds describe-db-instance-automated-backups --db-instance-identifier rebom-dev-pg @aws --query "DBInstanceAutomatedBackups[].DBInstanceAutomatedBackupsArn" --output text 2>$null
        $ebs = aws ec2 describe-volumes --filters "Name=status,Values=available" @aws --query "Volumes[].VolumeId" --output text
        $sgs = aws ec2 describe-security-groups --filters "Name=tag:elbv2.k8s.aws/cluster,Values=rebom-eks" @aws --query "SecurityGroups[].GroupId" --output text
        $items = [ordered]@{ "시크릿 rebom/*" = $secrets; "Glue DB" = $glue; "로그 그룹" = $logs; "RDS 수동 스냅샷" = $snaps; "RDS 보존 자동 백업" = $autob; "분리된 EBS" = $ebs; "LB Controller 보안그룹" = $sgs }
        $items.GetEnumerator() | ForEach-Object { "{0}: {1}" -f $_.Key, ($(if ($_.Value) { $_.Value } else { "(없음)" })) }
        if ($Plan) { return }
        foreach ($s in ($secrets -split '\s+' | Where-Object { $_ })) { if (Confirm-Name $s) { aws secretsmanager delete-secret --secret-id $s --force-delete-without-recovery @aws | Out-Null } }
        foreach ($g in ($glue -split '\s+' | Where-Object { $_ })) { if (Confirm-Name "glue:$g") { aws glue delete-database --name $g @aws } }
        foreach ($l in ($logs -split '\s+' | Where-Object { $_ })) { if (Confirm-Name $l) { aws logs delete-log-group --log-group-name $l @aws } }
        foreach ($s in ($snaps -split '\s+' | Where-Object { $_ })) { if (Confirm-Name $s) { aws rds delete-db-snapshot --db-snapshot-identifier $s @aws | Out-Null } }
        foreach ($a in ($autob -split '\s+' | Where-Object { $_ })) { if (Confirm-Name "automated-backups") { aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn $a @aws | Out-Null } }
        foreach ($v in ($ebs -split '\s+' | Where-Object { $_ })) { if (Confirm-Name $v) { aws ec2 delete-volume --volume-id $v @aws } }
        foreach ($g in ($sgs -split '\s+' | Where-Object { $_ })) { if (Confirm-Name $g) { aws ec2 delete-security-group --group-id $g @aws } }
        Write-Host "Athena: 기본 워크그룹 primary 는 지울 수 없고, 결과 파일은 데이터 버킷과 함께 지워졌다."
    }

    11 {
        foreach ($m in @("scheduler", "edge", "eks", "database", "compute", "storage", "registry", "network")) {
            $left = terraform "-chdir=$(Join-Path $tf $m)" state list 2>$null | Where-Object { $_ -notmatch '^data\.' }
            "{0,-10} {1}" -f $m, $(if ($left) { "남음: $($left -join ', ')" } else { "비었음" })
        }
        Write-Host "모두 비었으면 12 단계로. aws login --profile $FullProfile 도 해 둔다."
    }

    12 {
        aws sts get-caller-identity --profile $FullProfile --query Arn --output text
        Invoke-Tf "access" @("init", "-input=false", "-reconfigure", "-backend-config=profile=$FullProfile")
        $extra = @("-var", "workload_profile=$FullProfile", "-var", "identity_profile=$IdentityProfile")
        if ($Plan) { Invoke-Tf "access" (@("plan", "-destroy") + $extra); return }
        Write-Host "이 단계 뒤로 rebom 프로필(rebom-admin 역할)은 못 쓴다. 559987919299 기본 그룹(AccountFullAccessRole)으로만 들어간다."
        if (Confirm-Name "access") { Invoke-Tf "access" (@("destroy") + $extra) }
    }

    13 {
        $fa = @("--profile", $FullProfile, "--region", $Region)
        aws s3 ls "s3://$stateBucket" --recursive @fa
        if ($Plan) { return }
        if (-not (Confirm-Name $stateBucket)) { return }
        # 버전 관리 버킷: 모든 버전과 삭제 마커를 1000개씩 지운 뒤 버킷 삭제
        do {
            $page = aws s3api list-object-versions --bucket $stateBucket --max-items 1000 @fa --output json | ConvertFrom-Json
            $objs = @(@($page.Versions) + @($page.DeleteMarkers) | Where-Object { $_ } | ForEach-Object { @{ Key = $_.Key; VersionId = $_.VersionId } })
            if ($objs.Count -gt 0) {
                $tmp = New-TemporaryFile
                [IO.File]::WriteAllText($tmp, (@{ Objects = $objs; Quiet = $true } | ConvertTo-Json -Depth 4 -Compress))
                aws s3api delete-objects --bucket $stateBucket --delete "file://$tmp" @fa | Out-Null
                Remove-Item $tmp
            }
        } while ($objs.Count -gt 0)
        aws s3api delete-bucket --bucket $stateBucket @fa
        Write-Host "철거 끝. 콘솔 Billing 에서 남은 요금과 Cost Explorer 를 다음 날 한 번 더 본다."
    }
}
