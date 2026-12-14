# Alarms, notifications and the dashboard (ADR 0010 D11). Metrics come from two places:
#   - the services, through the ADOT sidecar and EMF, in the namespace var.metric_namespace (docs/OBSERVABILITY.md section 3);
#   - AWS itself (SQS, ALB, ECS Container Insights, RDS, ElastiCache), which is not re-emitted.
# Every alarm sends ALARM and OK to one SNS topic. Which dimension sets exist for the service metrics is decided by
# infrastructure/config/otel-collector-aws.yaml; tests/parity/otel-collector.test.ts checks that this file only uses those.

variable "name" {
  description = "Resource prefix, csms-<env>."
  type        = string
}
variable "region" { type = string }
variable "metric_namespace" {
  description = "CloudWatch namespace of the service metrics (CSMS/dev)."
  type        = string
}
variable "cluster_name" {
  description = "ECS cluster (Container Insights is enabled on it)."
  type        = string
}
variable "service_names" {
  description = "ECS services whose running task count is alarmed."
  type        = list(string)
}
variable "queues" {
  description = "Queues to watch: key => { name, dlq_name }."
  type        = map(object({ name = string, dlq_name = string }))
}
variable "albs" {
  description = "Load balancers to watch: key => arn_suffix (the CloudWatch LoadBalancer dimension)."
  type        = map(string)
}
variable "db_identifier" { type = string }
variable "redis_node_count" {
  description = "Number of ElastiCache nodes. Known at plan time, unlike the node ids (which exist after apply), so it can drive `count`."
  type        = number
}
variable "redis_cluster_ids" {
  description = "ElastiCache node ids (CacheClusterId dimension), one per node."
  type        = list(string)
}
variable "alert_email" {
  description = "Address that receives alarm notifications. null: the topic exists and nothing subscribes (subscribe by hand or in a later change)."
  type        = string
  default     = null
}
variable "paused" {
  description = "Dev is paused (ECS at 0, NAT removed). Alarms that would fire because everything is stopped are told to treat missing data as fine."
  type        = bool
  default     = false
}

# ----- thresholds: the author's defaults, not validated against load -----
variable "queue_oldest_age_seconds" {
  description = "Oldest message age that means a consumer is not keeping up."
  type        = number
  default     = 300
}
variable "outbox_oldest_age_seconds" {
  description = "Oldest unpublished CommandRequested row that means the outbox publisher is stuck. The publisher polls every second."
  type        = number
  default     = 120
}
variable "loop_stale_seconds" {
  description = "A Coordinator loop that has not completed a tick for this long is stuck. Metrics are exported every 60 s, so keep this well above 60."
  type        = number
  default     = 300
}
variable "availability_threshold_percent" {
  description = "Alarm when the share of timely, valid answers to stations drops below this over 5 minutes. The objective is 99.9% (architecture section 1); this is an early warning, not proof of the objective."
  type        = number
  default     = 99
}
variable "availability_min_calls" {
  description = "Below this many calls in the window the availability alarm stays quiet: one failed call out of two is not an outage."
  type        = number
  default     = 20
}
variable "alb_5xx_threshold" {
  description = "5xx answers per 5 minutes that raise the alarm."
  type        = number
  default     = 10
}
variable "db_cpu_percent" {
  type    = number
  default = 80
}
variable "db_free_storage_bytes" {
  type    = number
  default = 2147483648 # 2 GiB
}
variable "db_connections" {
  description = "Connections that mean the pool settings or a leak need a look (dev instance class)."
  type        = number
  default     = 60
}
variable "redis_memory_percent" {
  description = "Redis uses noeviction (infrastructure/config/redis.json), so a full cache rejects writes."
  type        = number
  default     = 80
}

locals {
  ns           = var.metric_namespace
  period       = 300
  paused_data  = var.paused ? "notBreaching" : "breaching"
  alarm_prefix = var.name
  # Coordinator loops that report a heartbeat (LoopRunner). The job consumer is a queue consumer, watched through the queue age.
  heartbeat_loops = ["outbox", "sweep", "summary", "reconcile"]
}

resource "aws_sns_topic" "alerts" {
  name = "${var.name}-alerts"
  # No customer-managed KMS key: CloudWatch alarms cannot publish to a topic encrypted with the AWS-managed key, and the
  # messages hold alarm names and numbers only. Revisit with a customer-managed key if the content changes.
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == null ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

locals {
  actions = [aws_sns_topic.alerts.arn]
}

# ===== Queues (P2, and the visible end of P1): a dead-lettered message is a failed event; an old one is a stuck consumer =====
resource "aws_cloudwatch_metric_alarm" "dlq_not_empty" {
  for_each            = var.queues
  alarm_name          = "${local.alarm_prefix}-${each.key}-dlq-not-empty"
  alarm_description   = "A message reached the ${each.key} dead-letter queue. Inspect it and redrive only after the cause is fixed (docs/RELIABILITY.md, DLQ redrive runbook)."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.dlq_name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

resource "aws_cloudwatch_metric_alarm" "queue_oldest_age" {
  for_each            = var.queues
  alarm_name          = "${local.alarm_prefix}-${each.key}-queue-oldest-message-age"
  alarm_description   = "The oldest message in the ${each.key} queue is older than ${var.queue_oldest_age_seconds} s: its consumer is not keeping up or is down."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = each.value.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.queue_oldest_age_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching" # SQS publishes no age for an empty queue
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

# ===== The Coordinator (P1): the outbox and its loops =====
resource "aws_cloudwatch_metric_alarm" "outbox_oldest_age" {
  alarm_name          = "${local.alarm_prefix}-outbox-oldest-age"
  alarm_description   = "A command has waited in the outbox for over ${var.outbox_oldest_age_seconds} s: the Coordinator's outbox publisher is stuck or SQS refuses its messages."
  namespace           = local.ns
  metric_name         = "csms.outbox.oldest_age"
  dimensions          = { "service.name" = "comm-recon-coordinator" }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.outbox_oldest_age_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching" # the "metrics missing" alarm below covers a Coordinator that stopped reporting
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

# Heartbeat: `csms.loop.last_success_timestamp` is the Unix time of the loop's last good tick. Age = now minus that.
resource "aws_cloudwatch_metric_alarm" "loop_stale" {
  for_each            = toset(local.heartbeat_loops)
  alarm_name          = "${local.alarm_prefix}-coordinator-loop-${each.key}-stale"
  alarm_description   = "The Coordinator's ${each.key} loop has not completed a tick for over ${var.loop_stale_seconds} s, or stopped reporting."
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.loop_stale_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = local.paused_data
  alarm_actions       = local.actions
  ok_actions          = local.actions

  metric_query {
    id          = "age"
    expression  = "TIME() - last"
    label       = "seconds since the last good tick"
    return_data = true
  }
  metric_query {
    id = "last"
    metric {
      namespace   = local.ns
      metric_name = "csms.loop.last_success_timestamp"
      dimensions  = { loop = each.key }
      period      = 60
      stat        = "Maximum"
    }
  }
}

# The Coordinator's gauges keep reporting only while the summary is fresh (three missed refreshes stop them). No data for five
# minutes therefore means the Coordinator, Control or the telemetry pipeline is down. The threshold can never be reached by a value.
resource "aws_cloudwatch_metric_alarm" "operational_metrics_missing" {
  alarm_name          = "${local.alarm_prefix}-operational-metrics-missing"
  alarm_description   = "The operational gauges (offline stations, incomplete sessions, open incidents, outbox) stopped reporting: the Coordinator, Control or the telemetry sidecar is down. The other operational alarms cannot be trusted until this clears."
  namespace           = local.ns
  metric_name         = "csms.outbox.unpublished"
  dimensions          = { "service.name" = "comm-recon-coordinator" }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  threshold           = 1000000000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = local.paused_data
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

# ===== P0: what operations should look at first =====
# Critical incidents that stay open. SessionIncomplete and InboxConflict are the critical types (ADR 0010 D8); the sum is taken
# over both so one alarm covers the severity. 30 minutes is long enough for an operator to react to the first notice.
resource "aws_cloudwatch_metric_alarm" "critical_incidents_open" {
  alarm_name          = "${local.alarm_prefix}-critical-incidents-open"
  alarm_description   = "A critical operational incident (an incomplete session or a conflicting duplicate) has been open for 30 minutes. List them with GET /api/v1/incidents?severity=critical&state=Open."
  evaluation_periods  = 6
  datapoints_to_alarm = 6
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching" # a gauge with nothing open reports no data point; the metrics-missing alarm covers an outage
  alarm_actions       = local.actions
  ok_actions          = local.actions

  metric_query {
    id          = "critical"
    expression  = "FILL(a, 0) + FILL(b, 0)"
    label       = "open critical incidents"
    return_data = true
  }
  metric_query {
    id = "a"
    metric {
      namespace   = local.ns
      metric_name = "csms.incidents.open"
      dimensions  = { type = "SessionIncomplete", severity = "critical" }
      period      = 300
      stat        = "Maximum"
    }
  }
  metric_query {
    id = "b"
    metric {
      namespace   = local.ns
      metric_name = "csms.incidents.open"
      dimensions  = { type = "InboxConflict", severity = "critical" }
      period      = 300
      stat        = "Maximum"
    }
  }
}

# ===== The availability SLI (P1): timely, valid answers to stations =====
# good = accepted + denied. bad = a CALLERROR caused by a dependency or an internal fault, or a timeout. A CALLERROR with category
# `protocol` is the station's own mistake and is not counted at all (docs/OBSERVABILITY.md section 3). Below var.availability_min_calls
# calls in the window the value is 100, so a quiet dev environment does not alarm.
resource "aws_cloudwatch_metric_alarm" "availability" {
  alarm_name          = "${local.alarm_prefix}-availability-sli"
  alarm_description   = "Fewer than ${var.availability_threshold_percent}% of calls from stations got a timely, valid answer over 5 minutes. The objective is 99.9% (architecture section 1); this is an early warning and is not a measurement of it."
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = var.availability_threshold_percent
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching" # no calls, no judgement
  alarm_actions       = local.actions
  ok_actions          = local.actions

  metric_query {
    id          = "sli"
    expression  = "IF(total >= ${var.availability_min_calls}, 100 * good / total, 100)"
    label       = "availability SLI (%)"
    return_data = true
  }
  metric_query {
    id         = "total"
    expression = "good + bad"
    label      = "eligible calls"
  }
  metric_query {
    id         = "good"
    expression = "FILL(accepted, 0) + FILL(denied, 0)"
    label      = "good calls"
  }
  metric_query {
    id         = "bad"
    expression = "FILL(err_dep, 0) + FILL(err_int, 0) + FILL(timeouts, 0)"
    label      = "bad calls"
  }
  dynamic "metric_query" {
    for_each = {
      accepted = { result = "accepted" }
      denied   = { result = "denied" }
      timeouts = { result = "timeout" }
    }
    content {
      id = metric_query.key
      metric {
        namespace   = local.ns
        metric_name = "csms.ocpp.call.total"
        dimensions  = metric_query.value
        period      = 300
        stat        = "Sum"
      }
    }
  }
  dynamic "metric_query" {
    for_each = {
      err_dep = "dependency"
      err_int = "internal"
    }
    content {
      id = metric_query.key
      metric {
        namespace   = local.ns
        metric_name = "csms.ocpp.call.total"
        dimensions  = { result = "callerror", category = metric_query.value }
        period      = 300
        stat        = "Sum"
      }
    }
  }
}

# ===== ECS (P2) =====
resource "aws_cloudwatch_metric_alarm" "ecs_running_below_desired" {
  for_each            = toset(var.service_names)
  alarm_name          = "${local.alarm_prefix}-${each.key}-running-below-desired"
  alarm_description   = "${each.key} has fewer running tasks than desired for 5 minutes. Look at the ECS service events and the deployment circuit breaker."
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  # While dev is paused ECS desired is 0 and the metrics may be absent: not a failure.
  treat_missing_data = local.paused_data
  alarm_actions      = local.actions
  ok_actions         = local.actions

  metric_query {
    id          = "missing"
    expression  = "desired - running"
    label       = "desired minus running tasks"
    return_data = true
  }
  metric_query {
    id = "desired"
    metric {
      namespace   = "ECS/ContainerInsights"
      metric_name = "DesiredTaskCount"
      dimensions  = { ClusterName = var.cluster_name, ServiceName = each.key }
      period      = 60
      stat        = "Maximum"
    }
  }
  metric_query {
    id = "running"
    metric {
      namespace   = "ECS/ContainerInsights"
      metric_name = "RunningTaskCount"
      dimensions  = { ClusterName = var.cluster_name, ServiceName = each.key }
      period      = 60
      stat        = "Minimum"
    }
  }
}

# ===== ALB (P2) =====
resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  for_each = var.albs
  # Both counters: the load balancer's own 5xx (no healthy target, timeouts) and the 5xx the targets returned.
  alarm_name          = "${local.alarm_prefix}-${each.key}-alb-5xx"
  alarm_description   = "The ${each.key} load balancer answered at least ${var.alb_5xx_threshold} requests with 5xx in 5 minutes."
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = var.alb_5xx_threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions

  metric_query {
    id          = "errors"
    expression  = "FILL(elb, 0) + FILL(target, 0)"
    label       = "5xx answers"
    return_data = true
  }
  metric_query {
    id = "elb"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_ELB_5XX_Count"
      dimensions  = { LoadBalancer = each.value }
      period      = local.period
      stat        = "Sum"
    }
  }
  metric_query {
    id = "target"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = { LoadBalancer = each.value }
      period      = local.period
      stat        = "Sum"
    }
  }
}

# ===== RDS (P2) =====
resource "aws_cloudwatch_metric_alarm" "db" {
  for_each = {
    cpu         = { metric = "CPUUtilization", stat = "Average", threshold = var.db_cpu_percent, op = "GreaterThanThreshold", periods = 3, what = "CPU above ${var.db_cpu_percent}%" }
    storage     = { metric = "FreeStorageSpace", stat = "Minimum", threshold = var.db_free_storage_bytes, op = "LessThanThreshold", periods = 1, what = "free storage below ${var.db_free_storage_bytes} bytes" }
    connections = { metric = "DatabaseConnections", stat = "Maximum", threshold = var.db_connections, op = "GreaterThanThreshold", periods = 3, what = "more than ${var.db_connections} connections" }
  }
  alarm_name          = "${local.alarm_prefix}-db-${each.key}"
  alarm_description   = "RDS ${var.db_identifier}: ${each.value.what}."
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBInstanceIdentifier = var.db_identifier }
  statistic           = each.value.stat
  period              = local.period
  evaluation_periods  = each.value.periods
  datapoints_to_alarm = each.value.periods
  threshold           = each.value.threshold
  comparison_operator = each.value.op
  treat_missing_data  = "notBreaching" # a stopped instance (pause-dev.sh) reports nothing
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

# ===== ElastiCache Redis (P2) =====
resource "aws_cloudwatch_metric_alarm" "redis_memory" {
  count               = var.redis_node_count
  alarm_name          = "${local.alarm_prefix}-redis-memory-${count.index}"
  alarm_description   = "Redis memory above ${var.redis_memory_percent}%. With noeviction a full cache rejects writes: the gateway then falls back to PostgreSQL for routing (ADR 0008 D2)."
  namespace           = "AWS/ElastiCache"
  metric_name         = "DatabaseMemoryUsagePercentage"
  dimensions          = { CacheClusterId = var.redis_cluster_ids[count.index] }
  statistic           = "Maximum"
  period              = local.period
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.redis_memory_percent
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

output "topic_arn" { value = aws_sns_topic.alerts.arn }
output "alarm_names" {
  value = concat(
    [for a in aws_cloudwatch_metric_alarm.dlq_not_empty : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.queue_oldest_age : a.alarm_name],
    [aws_cloudwatch_metric_alarm.outbox_oldest_age.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.loop_stale : a.alarm_name],
    [aws_cloudwatch_metric_alarm.operational_metrics_missing.alarm_name],
    [aws_cloudwatch_metric_alarm.critical_incidents_open.alarm_name],
    [aws_cloudwatch_metric_alarm.availability.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.ecs_running_below_desired : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.alb_5xx : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.db : a.alarm_name],
    aws_cloudwatch_metric_alarm.redis_memory[*].alarm_name,
  )
}
