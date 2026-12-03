variable "name" { type = string }
variable "cluster_arn" { type = string }
variable "vpc_id" { type = string }
variable "subnet_ids" { type = list(string) }
variable "image" { type = string }
variable "container_port" {
  description = "Port the container listens on. null for a worker without a listener (no port mapping, no ingress)."
  type        = number
  default     = null
}
variable "cpu" { default = 256 }
variable "memory" { default = 512 }
variable "desired_count" { default = 2 }
variable "stop_timeout" {
  description = "Seconds ECS waits after SIGTERM before SIGKILL. Must exceed the gateway DRAIN_TIMEOUT_MS."
  default     = 30
}
variable "environment" {
  type    = map(string)
  default = {}
}
variable "secrets" {
  description = "ENV_NAME => Secrets Manager / SSM ARN injected at start."
  type        = map(string)
  default     = {}
}
variable "egress_dependency" {
  description = "Optional value from a network module output. Referencing it makes the service wait for the private-subnet egress route (NAT) before it is created or updated."
  type        = any
  default     = null
}
variable "target_group_arn" {
  type    = string
  default = null
}
variable "ingress_security_group_ids" {
  description = "Security groups allowed to reach container_port."
  type        = list(string)
  default     = []
}
variable "task_role_policy_statements" {
  description = "IAM statements for the task role (what the application itself may call). Empty: no permissions."
  type = list(object({
    sid       = string
    actions   = list(string)
    resources = list(string)
  }))
  default = []
}
variable "region" { type = string }
variable "log_retention_days" {
  description = "CloudWatch Logs retention for the service log group. Must be a value CloudWatch accepts (e.g. 7, 14, 30, 90)."
  type        = number
  default     = 30
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/csms/${var.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-task-"
  vpc_id      = var.vpc_id
  lifecycle { create_before_destroy = true }
}

resource "aws_vpc_security_group_ingress_rule" "from_sg" {
  count                        = var.container_port == null ? 0 : length(var.ingress_security_group_ids) # count, not for_each: the IDs may be unknown until apply
  security_group_id            = aws_security_group.this.id
  referenced_security_group_id = var.ingress_security_group_ids[count.index]
  from_port                    = var.container_port
  to_port                      = var.container_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Execution role: pull image, write logs, read ONLY the injected secrets.
resource "aws_iam_role" "execution" {
  name_prefix        = "${var.name}-exec-"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "secrets" {
  count = length(var.secrets) > 0 ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(var.secrets)
  }
}

resource "aws_iam_role_policy" "secrets" {
  count  = length(var.secrets) > 0 ? 1 : 0
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.secrets[0].json
}

# Task role: only the statements the caller passes (for example SQS on one queue).
resource "aws_iam_role" "task" {
  name_prefix        = "${var.name}-task-"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}
data "aws_iam_policy_document" "task" {
  count = length(var.task_role_policy_statements) > 0 ? 1 : 0
  dynamic "statement" {
    for_each = var.task_role_policy_statements
    content {
      sid       = statement.value.sid
      actions   = statement.value.actions
      resources = statement.value.resources
    }
  }
}
resource "aws_iam_role_policy" "task" {
  count  = length(var.task_role_policy_statements) > 0 ? 1 : 0
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task[0].json
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name         = var.name
    image        = var.image
    essential    = true
    stopTimeout  = var.stop_timeout
    portMappings = var.container_port == null ? [] : [{ containerPort = var.container_port }]
    environment  = [for k, v in var.environment : { name = k, value = v }]
    secrets      = [for k, v in var.secrets : { name = k, valueFrom = v }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this.name
        awslogs-region        = var.region
        awslogs-stream-prefix = var.name
      }
    }
  }])
}

resource "aws_ecs_service" "this" {
  name                               = var.name
  cluster                            = var.cluster_arn
  task_definition                    = aws_ecs_task_definition.this.arn
  desired_count                      = var.desired_count
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = var.target_group_arn == null ? null : 30
  depends_on                         = [var.egress_dependency]
  # CD registers new task definition revisions and points the service at them (ADR 0005).
  # var.image only seeds the first task definition.
  lifecycle { ignore_changes = [task_definition] }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.this.id]
    assign_public_ip = false
  }
  dynamic "load_balancer" {
    for_each = var.target_group_arn == null ? [] : [1]
    content {
      target_group_arn = var.target_group_arn
      container_name   = var.name
      container_port   = var.container_port
    }
  }
}

output "security_group_id" { value = aws_security_group.this.id }
output "service_arn" { value = aws_ecs_service.this.id }
output "task_definition_family" { value = aws_ecs_task_definition.this.family }
output "execution_role_arn" { value = aws_iam_role.execution.arn }
output "task_role_arn" { value = aws_iam_role.task.arn }
output "log_group_arn" { value = aws_cloudwatch_log_group.this.arn }
