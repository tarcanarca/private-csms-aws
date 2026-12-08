# GitHub Actions access to dev (ADR 0005).
# The account cannot use the GitHub OIDC provider, so GitHub authenticates as the IAM user below with an access key
# stored in GitHub secrets. The user can only assume the two roles; the roles hold the actual permissions.
# CI role: push images. CD role: deploy. The access key is created out-of-band (docs/DELIVERY.md section 3),
# so the secret never enters Terraform state.
data "aws_caller_identity" "current" {}

locals {
  account_id    = data.aws_caller_identity.current.account_id
  ecr_repo_arns = [for r in aws_ecr_repository.app : r.arn]
  ecs_services = {
    gateway     = module.gateway
    control     = module.control
    processor   = module.processor
    coordinator = module.coordinator
  }
}

resource "aws_iam_user" "github_actions" {
  name = "${local.name}-github-actions"
}

data "aws_iam_policy_document" "github_actions_user" {
  statement {
    actions   = ["sts:AssumeRole"]
    resources = [aws_iam_role.github_ecr_push.arn, aws_iam_role.github_deploy.arn]
  }
}

resource "aws_iam_user_policy" "github_actions" {
  name   = "assume-github-roles"
  user   = aws_iam_user.github_actions.name
  policy = data.aws_iam_policy_document.github_actions_user.json
}

# Both roles trust only the GitHub Actions user.
data "aws_iam_policy_document" "github_role_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_user.github_actions.arn]
    }
  }
}

resource "aws_iam_role" "github_ecr_push" {
  name               = "${local.name}-github-ecr-push"
  assume_role_policy = data.aws_iam_policy_document.github_role_trust.json
}

data "aws_iam_policy_document" "github_ecr_push" {
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = local.ecr_repo_arns
  }
}

resource "aws_iam_role_policy" "github_ecr_push" {
  role   = aws_iam_role.github_ecr_push.id
  policy = data.aws_iam_policy_document.github_ecr_push.json
}

resource "aws_iam_role" "github_deploy" {
  name               = "${local.name}-github-deploy"
  assume_role_policy = data.aws_iam_policy_document.github_role_trust.json
}

data "aws_iam_policy_document" "github_deploy" {
  statement {
    sid       = "EcrRead"
    actions   = ["ecr:DescribeImages"]
    resources = local.ecr_repo_arns
  }
  # These two ECS actions do not support resource-level permissions.
  statement {
    sid       = "TaskDefinitions"
    actions   = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"]
    resources = ["*"]
  }
  statement {
    sid       = "Services"
    actions   = ["ecs:DescribeServices", "ecs:UpdateService"]
    resources = [for s in local.ecs_services : s.service_arn]
  }
  statement {
    sid       = "MigrationRunTask"
    actions   = ["ecs:RunTask"]
    resources = ["arn:aws:ecs:${var.region}:${local.account_id}:task-definition/${module.control.task_definition_family}:*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }
  statement {
    sid       = "MigrationTasks"
    actions   = ["ecs:DescribeTasks", "ecs:StopTask"]
    resources = ["arn:aws:ecs:${var.region}:${local.account_id}:task/${aws_ecs_cluster.this.name}/*"]
  }
  statement {
    sid       = "PassServiceRoles"
    actions   = ["iam:PassRole"]
    resources = flatten([for s in local.ecs_services : [s.execution_role_arn, s.task_role_arn]])
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
  statement {
    sid       = "MigrationLogs"
    actions   = ["logs:GetLogEvents"]
    resources = ["${module.control.log_group_arn}:log-stream:*"]
  }
}

resource "aws_iam_role_policy" "github_deploy" {
  role   = aws_iam_role.github_deploy.id
  policy = data.aws_iam_policy_document.github_deploy.json
}

output "github_ecr_push_role_arn" { value = aws_iam_role.github_ecr_push.arn }
output "github_deploy_role_arn" { value = aws_iam_role.github_deploy.arn }
output "github_actions_user_name" { value = aws_iam_user.github_actions.name }
