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
variable "telemetry_enabled" {
  description = "Run the ADOT collector as a sidecar and turn on the application's OpenTelemetry (ADR 0010). Needs the shared collector config files under infrastructure/config."
  type        = bool
  default     = false
}
variable "otel_collector_image" {
  description = "ADOT collector image. Must equal dockerImage in infrastructure/config/otel-collector.json (checked by tests/parity/otel-collector.test.ts)."
  type        = string
  default     = null
}
variable "otel_shared_config" {
  description = "Content of infrastructure/config/otel-collector.yaml."
  type        = string
  default     = null
}
variable "otel_aws_config" {
  description = "Content of infrastructure/config/otel-collector-aws.yaml."
  type        = string
  default     = null
}
variable "metric_namespace" {
  description = "CloudWatch namespace of the metrics the collector writes, one per environment (for example CSMS/dev)."
  type        = string
  default     = null
}
variable "trace_sample_ratio" {
  description = "Share of root traces the application records (TELEMETRY_SAMPLE_RATIO). Dev records all."
  type        = number
  default     = 1
}
variable "log_retention_days" {
  description = "CloudWatch Logs retention for the service log group. Must be a value CloudWatch accepts (e.g. 7, 14, 30, 90)."
  type        = number
  default     = 30
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/csms/${var.name}"
  retention_in_days = var.log_retention_days
}

locals {
  telemetry = var.telemetry_enabled
  # The collector sidecar needs memory of its own (memory_limiter in the shared config is 128 MiB). Fargate accepts 512, 1024
  # or 2048 MiB with 256 CPU units, so a service that asked for 512 gets 1024 while telemetry is on.
  task_memory = local.telemetry ? max(var.memory, 1024) : var.memory
  # The application sends OTLP to the sidecar on localhost (awsvpc tasks share one network namespace).
  telemetry_environment = local.telemetry ? {
    TELEMETRY_ENABLED           = "true"
    OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318"
    OTEL_SERVICE_NAME           = var.name
    TELEMETRY_SAMPLE_RATIO      = tostring(var.trace_sample_ratio)
  } : {}
  # Metrics land in a log group of their own (EMF records), separate from the application log.
  emf_log_group = "/csms/${var.name}/metrics"
}

# EMF records written by the sidecar. CloudWatch turns them into metrics; the records themselves are only useful for debugging.
resource "aws_cloudwatch_log_group" "metrics" {
  count             = local.telemetry ? 1 : 0
  name              = local.emf_log_group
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

# What the collector sidecar may do with the task role: send traces to X-Ray and write EMF records to this service's metrics log
# group. Nothing else, and no read access.
data "aws_iam_policy_document" "telemetry" {
  count = local.telemetry ? 1 : 0
  statement {
    sid       = "XRayWrite"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets", "xray:GetSamplingStatisticSummaries"]
    resources = ["*"] # X-Ray write actions do not support resource-level permissions
  }
  statement {
    sid       = "EmfLogWrite"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.metrics[0].arn}:*"]
  }
}
resource "aws_iam_role_policy" "telemetry" {
  count  = local.telemetry ? 1 : 0
  name   = "telemetry"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.telemetry[0].json
}

resource "aws_ecs_task_definition" "this" {
  # A replacement of this resource (a new sidecar, a new memory size) must not deregister the old revision: a service that still
  # runs an INACTIVE revision cannot start replacement tasks. Terraform reads this flag from the stored state, so it protects every
  # replacement after the first apply that sets it. The first replacement, which adds the telemetry sidecar, deregisters the
  # revisions Terraform tracked (26, 28, 17 and 6 in dev on 2026-12-14); the services run CD's revisions (ADR 0005), not those.
  skip_destroy             = true
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = local.task_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode(concat(
    [{
      name         = var.name
      image        = var.image
      essential    = true
      stopTimeout  = var.stop_timeout
      portMappings = var.container_port == null ? [] : [{ containerPort = var.container_port }]
      environment  = [for k, v in merge(var.environment, local.telemetry_environment) : { name = k, value = v }]
      secrets      = [for k, v in var.secrets : { name = k, valueFrom = v }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.this.name
          awslogs-region        = var.region
          awslogs-stream-prefix = var.name
        }
      }
    }],
    # Not essential: if the collector stops, the service keeps charging. The application's exporters then fail quietly and
    # telemetry is lost until ECS restarts the sidecar with the task. There is deliberately no dependsOn, so a slow collector
    # never delays the application.
    local.telemetry ? [{
      name      = "otel-collector"
      image     = var.otel_collector_image
      essential = false
      # The two config files are passed in the environment and merged by the collector (shared first, AWS exporters second).
      command           = ["--config=env:CSMS_OTEL_SHARED_CONFIG", "--config=env:CSMS_OTEL_AWS_CONFIG"]
      memoryReservation = 128
      environment = [
        { name = "CSMS_OTEL_SHARED_CONFIG", value = var.otel_shared_config },
        { name = "CSMS_OTEL_AWS_CONFIG", value = var.otel_aws_config },
        { name = "AWS_REGION", value = var.region },
        { name = "CSMS_METRIC_NAMESPACE", value = var.metric_namespace },
        { name = "CSMS_EMF_LOG_GROUP", value = local.emf_log_group },
        { name = "OTEL_SERVICE_NAME", value = var.name },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.this.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "${var.name}-otel"
        }
      }
    }] : [],
  ))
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
output "name" { value = aws_ecs_service.this.name }
