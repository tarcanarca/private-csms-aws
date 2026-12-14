locals {
  name = "csms-dev"
  # See docs/DEV-PAUSE-RESUME.md. Paused removes only stateless hourly-billed resources.
  ecs_desired_count = var.paused ? 0 : var.ecs_desired_count
  nat_gateway_count = var.paused ? 0 : 1
  inbound_queue     = jsondecode(file("${path.module}/../../../config/inbound-queue.json"))
  command_queue     = jsondecode(file("${path.module}/../../../config/command-queue.json"))
  redis             = jsondecode(file("${path.module}/../../../config/redis.json"))
  # OpenTelemetry collector sidecar (ADR 0010). One image and one pair of config files for every service; the same image and the
  # shared part run locally from docker-compose.yml (environment parity rule E1).
  otel               = jsondecode(file("${path.module}/../../../config/otel-collector.json"))
  otel_shared_config = file("${path.module}/../../../config/otel-collector.yaml")
  otel_aws_config    = file("${path.module}/../../../config/otel-collector-aws.yaml")
  metric_namespace   = "CSMS/dev"
  telemetry = {
    telemetry_enabled    = var.telemetry_enabled
    otel_collector_image = local.otel.dockerImage
    otel_shared_config   = local.otel_shared_config
    otel_aws_config      = local.otel_aws_config
    metric_namespace     = local.metric_namespace
    trace_sample_ratio   = var.trace_sample_ratio
  }
  # ElastiCache has TLS in transit (modules/cache default), so clients use rediss://. Locally it is plain redis://.
  redis_url = "rediss://${module.redis.endpoint}:${module.redis.port}"
}

module "network" {
  source            = "../../modules/network"
  name              = local.name
  nat_gateway_count = local.nat_gateway_count
}

resource "aws_ecs_cluster" "this" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_ecr_repository" "app" {
  for_each             = toset(["ocpp-gateway", "charging-control", "charging-event-processor", "comm-recon-coordinator"])
  name                 = each.key
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
}

# Secret CONTAINERS only. Values are set out-of-band (never in Terraform state):
#   aws secretsmanager put-secret-value --secret-id <name> --secret-string '...'
resource "aws_secretsmanager_secret" "internal_api_token" { name = "${local.name}/internal-api-token" }
resource "aws_secretsmanager_secret" "operator_api_token" { name = "${local.name}/operator-api-token" }
# HMAC key for RFID tags (ADR 0006). At least 32 bytes. Changing it invalidates every enrolled tag.
resource "aws_secretsmanager_secret" "idtag_pepper" { name = "${local.name}/idtag-pepper" }
# Connection URL of the least-privilege PostgreSQL role csms_coordinator (migration 0009, ADR 0008). The migration
# creates the role NOLOGIN; its password and this URL are set out of band: docs/ENVIRONMENTS.md section 8.1.
resource "aws_secretsmanager_secret" "coordinator_database_url" { name = "${local.name}/coordinator-database-url" }

# Async inbound OCPP events: gateway -> queue -> event processor -> Control (ADR 0006 Q).
# Shared with the local ElasticMQ queue and the test queues (environment parity rule E1, docs/ENVIRONMENTS.md).
module "inbound_queue" {
  source                        = "../../modules/queue"
  name                          = "${local.name}-inbound"
  visibility_timeout_seconds    = local.inbound_queue.visibilityTimeoutSeconds
  receive_wait_time_seconds     = local.inbound_queue.receiveWaitTimeSeconds
  max_receive_count             = local.inbound_queue.maxReceiveCount
  message_retention_seconds     = local.inbound_queue.messageRetentionSeconds
  dlq_message_retention_seconds = local.inbound_queue.dlqMessageRetentionSeconds
}

# Coordinator jobs (ADR 0008): wakeup and retry until a command leaves Queued. Same rule E1 sharing as above.
module "command_queue" {
  source                        = "../../modules/queue"
  name                          = "${local.name}-command-work"
  visibility_timeout_seconds    = local.command_queue.visibilityTimeoutSeconds
  receive_wait_time_seconds     = local.command_queue.receiveWaitTimeSeconds
  max_receive_count             = local.command_queue.maxReceiveCount
  message_retention_seconds     = local.command_queue.messageRetentionSeconds
  dlq_message_retention_seconds = local.command_queue.dlqMessageRetentionSeconds
}
# Gateway lease and wakeup routing hints (ADR 0008). Shared with the local container and test Redis (rule E1).
# Reachable from the gateway and the command coordinator.
module "redis" {
  source                     = "../../modules/cache"
  name                       = "${local.name}-redis"
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  ingress_security_group_ids = [module.gateway.security_group_id, module.coordinator.security_group_id]
  engine_version             = local.redis.engineVersion
  parameter_group_family     = local.redis.parameterGroupFamily
  node_type                  = local.redis.nodeType
  num_cache_nodes            = local.redis.numCacheNodes
  port                       = local.redis.port
  maxmemory_policy           = local.redis.maxmemoryPolicy
}
module "public_alb" {
  source               = "../../modules/alb"
  name                 = "${local.name}-public"
  vpc_id               = module.network.vpc_id
  subnet_ids           = module.network.public_subnet_ids
  internal             = false
  certificate_arn      = var.public_certificate_arn
  target_port          = 9000
  ingress_cidrs        = var.station_ingress_cidrs
  deregistration_delay = 60
}

module "internal_alb" {
  source                     = "../../modules/alb"
  name                       = "${local.name}-int"
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  internal                   = true
  certificate_arn            = var.internal_certificate_arn
  target_port                = 8080
  ingress_cidrs              = var.internal_client_cidrs
  ingress_security_group_ids = [module.gateway.security_group_id, module.processor.security_group_id, module.coordinator.security_group_id]
}

# Private zone for exactly one host, so it does not shadow other records under the parent domain.
# The internal ALB certificate is issued for this name, not for the amazonaws.com DNS name.
#resource "aws_route53_zone" "internal" {
#  name = var.internal_hostname
#  vpc {
#    vpc_id = module.network.vpc_id
#  }
#}

#resource "aws_route53_record" "internal_alb" {
#  zone_id = aws_route53_zone.internal.zone_id
#  name    = var.internal_hostname
#  type    = "A"
#  alias {
#    name                   = module.internal_alb.dns_name
#    zone_id                = module.internal_alb.zone_id
#    evaluate_target_health = true
#  }
#}

module "gateway" {
  source                     = "../../modules/ecs-service"
  telemetry_enabled          = local.telemetry.telemetry_enabled
  otel_collector_image       = local.telemetry.otel_collector_image
  otel_shared_config         = local.telemetry.otel_shared_config
  otel_aws_config            = local.telemetry.otel_aws_config
  metric_namespace           = local.telemetry.metric_namespace
  trace_sample_ratio         = local.telemetry.trace_sample_ratio
  name                       = "ocpp-gateway"
  region                     = var.region
  cluster_arn                = aws_ecs_cluster.this.arn
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  image                      = var.gateway_image
  desired_count              = local.ecs_desired_count
  egress_dependency          = module.network.egress_ready
  container_port             = 9000
  target_group_arn           = module.public_alb.target_group_arn
  ingress_security_group_ids = [module.public_alb.security_group_id]
  stop_timeout               = 30
  environment = {
    CONTROL_BASE_URL        = "https://${var.internal_hostname}" # fqdn: record exists before tasks start
    REQUIRE_FORWARDED_HTTPS = "true"
    DRAIN_TIMEOUT_MS        = "20000"
    INBOUND_QUEUE_URL       = module.inbound_queue.url
    AWS_REGION              = var.region
    REDIS_URL               = local.redis_url
  }
  # Enqueue-before-ack: send only.
  task_role_policy_statements = [{
    sid       = "InboundSend"
    actions   = ["sqs:SendMessage"]
    resources = [module.inbound_queue.arn]
  }]
  log_retention_days = var.log_retention_days
  secrets = {
    INTERNAL_API_TOKEN = aws_secretsmanager_secret.internal_api_token.arn
  }
}

module "control" {
  source                     = "../../modules/ecs-service"
  telemetry_enabled          = local.telemetry.telemetry_enabled
  otel_collector_image       = local.telemetry.otel_collector_image
  otel_shared_config         = local.telemetry.otel_shared_config
  otel_aws_config            = local.telemetry.otel_aws_config
  metric_namespace           = local.telemetry.metric_namespace
  trace_sample_ratio         = local.telemetry.trace_sample_ratio
  name                       = "charging-control"
  region                     = var.region
  cluster_arn                = aws_ecs_cluster.this.arn
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  image                      = var.control_image
  desired_count              = local.ecs_desired_count
  egress_dependency          = module.network.egress_ready
  container_port             = 8080
  target_group_arn           = module.internal_alb.target_group_arn
  ingress_security_group_ids = [module.internal_alb.security_group_id]
  log_retention_days         = var.log_retention_days
  environment = {
    LOG_LEVEL = "warn"
  }
  secrets = {
    INTERNAL_API_TOKEN = aws_secretsmanager_secret.internal_api_token.arn
    OPERATOR_API_TOKEN = aws_secretsmanager_secret.operator_api_token.arn
    DATABASE_URL       = module.database.database_url_secret_arn # value written by the database module
    IDTAG_PEPPER       = aws_secretsmanager_secret.idtag_pepper.arn
  }
}

# Worker without a listener or load balancer. Reaches Control through the internal ALB.
module "processor" {
  source               = "../../modules/ecs-service"
  telemetry_enabled    = local.telemetry.telemetry_enabled
  otel_collector_image = local.telemetry.otel_collector_image
  otel_shared_config   = local.telemetry.otel_shared_config
  otel_aws_config      = local.telemetry.otel_aws_config
  metric_namespace     = local.telemetry.metric_namespace
  trace_sample_ratio   = local.telemetry.trace_sample_ratio
  name                 = "charging-event-processor"
  region               = var.region
  cluster_arn          = aws_ecs_cluster.this.arn
  vpc_id               = module.network.vpc_id
  subnet_ids           = module.network.private_subnet_ids
  image                = var.processor_image
  desired_count        = local.ecs_desired_count
  egress_dependency    = module.network.egress_ready
  stop_timeout         = 30 # finishes messages in flight; unfinished ones reappear after the visibility timeout
  log_retention_days   = var.log_retention_days
  environment = {
    CONTROL_BASE_URL  = "https://${var.internal_hostname}"
    INBOUND_QUEUE_URL = module.inbound_queue.url
    AWS_REGION        = var.region
  }
  secrets = {
    INTERNAL_API_TOKEN = aws_secretsmanager_secret.internal_api_token.arn
  }
  task_role_policy_statements = [{
    sid       = "InboundConsume"
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
    resources = [module.inbound_queue.arn]
  }]
}

# Worker without a listener or load balancer (health on 9100 is for local use). Reaches Control through the internal
# ALB, the database as the least-privilege role csms_coordinator, the command-work queue and Redis. No inbound queue.
module "coordinator" {
  source               = "../../modules/ecs-service"
  telemetry_enabled    = local.telemetry.telemetry_enabled
  otel_collector_image = local.telemetry.otel_collector_image
  otel_shared_config   = local.telemetry.otel_shared_config
  otel_aws_config      = local.telemetry.otel_aws_config
  metric_namespace     = local.telemetry.metric_namespace
  trace_sample_ratio   = local.telemetry.trace_sample_ratio
  name                 = "comm-recon-coordinator"
  region               = var.region
  cluster_arn          = aws_ecs_cluster.this.arn
  vpc_id               = module.network.vpc_id
  subnet_ids           = module.network.private_subnet_ids
  image                = var.coordinator_image
  desired_count        = local.ecs_desired_count
  egress_dependency    = module.network.egress_ready
  stop_timeout         = 30
  log_retention_days   = var.log_retention_days
  environment = {
    CONTROL_BASE_URL  = "https://${var.internal_hostname}"
    COMMAND_QUEUE_URL = module.command_queue.url
    AWS_REGION        = var.region
    REDIS_URL         = local.redis_url
  }
  secrets = {
    INTERNAL_API_TOKEN       = aws_secretsmanager_secret.internal_api_token.arn
    COORDINATOR_DATABASE_URL = aws_secretsmanager_secret.coordinator_database_url.arn # value set out of band
  }
  # Outbox publisher sends, the job consumer receives; GetQueueAttributes serves the startup RedrivePolicy check.
  task_role_policy_statements = [{
    sid       = "CommandWork"
    actions   = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
    resources = [module.command_queue.arn]
  }]
}
# Alarms, the SNS topic and the dashboard (ADR 0010 D11, docs/OBSERVABILITY.md).
module "observability" {
  source            = "../../modules/observability"
  name              = local.name
  region            = var.region
  metric_namespace  = local.metric_namespace
  cluster_name      = aws_ecs_cluster.this.name
  service_names     = [module.gateway.name, module.control.name, module.processor.name, module.coordinator.name]
  db_identifier     = module.database.identifier
  redis_node_count  = local.redis.numCacheNodes
  redis_cluster_ids = tolist(module.redis.member_cluster_ids)
  alert_email       = var.alert_email
  paused            = var.paused
  queues = {
    inbound = { name = module.inbound_queue.name, dlq_name = module.inbound_queue.dlq_name }
    command = { name = module.command_queue.name, dlq_name = module.command_queue.dlq_name }
  }
  albs = {
    public   = module.public_alb.arn_suffix
    internal = module.internal_alb.arn_suffix
  }
}

module "database" {
  source                     = "../../modules/database"
  name                       = local.name
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  ingress_security_group_ids = [module.control.security_group_id, module.coordinator.security_group_id]
  multi_az                   = var.db_multi_az
}

output "public_alb_dns" { value = module.public_alb.dns_name }
output "internal_alb_dns" { value = module.internal_alb.dns_name }
output "database_endpoint" { value = module.database.endpoint }
output "database_url_app" {
  value     = module.database.database_url_app
  sensitive = true
}
output "database_master_secret_arn" { value = module.database.master_secret_arn }
output "inbound_queue_url" { value = module.inbound_queue.url }
output "inbound_dlq_url" { value = module.inbound_queue.dlq_url }
output "command_queue_url" { value = module.command_queue.url }
output "command_queue_arn" { value = module.command_queue.arn }
output "command_dlq_url" { value = module.command_queue.dlq_url }
output "idtag_pepper_secret_arn" { value = aws_secretsmanager_secret.idtag_pepper.arn }
output "coordinator_database_url_secret_arn" { value = aws_secretsmanager_secret.coordinator_database_url.arn }
output "redis_endpoint" { value = module.redis.endpoint }
output "alerts_topic_arn" { value = module.observability.topic_arn }
output "dashboard_name" { value = module.observability.dashboard_name }
