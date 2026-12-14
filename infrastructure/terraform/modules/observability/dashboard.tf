# One dashboard in three sections (docs/OBSERVABILITY.md): P0 charging operations, P1 CSMS reliability, P2 infrastructure.
# Metrics of the services come from the collector's EMF dimension sets (infrastructure/config/otel-collector-aws.yaml). EMF
# histograms keep Sum, SampleCount, Min and Max, so durations are shown as average (Sum / SampleCount) and maximum, not percentiles.

locals {
  coordinator = { "service.name" = "comm-recon-coordinator" }
  # The critical types come from the incident catalogue (packages/domain/incidents): type => severity.
  incident_types = {
    StationOffline       = "warning"
    StationFaulted       = "warning"
    SessionStale         = "warning"
    SessionIncomplete    = "critical"
    CommandIndeterminate = "warning"
    ReservationUnknown   = "warning"
    InboxConflict        = "critical"
  }
  dash_region = var.region

  widgets_p0 = [
    {
      type       = "text", x = 0, y = 0, width = 24, height = 1
      properties = { markdown = "# P0 Charging operations\nWhat operations should look at first. Incidents: `GET /api/v1/incidents`." }
    },
    {
      type = "metric", x = 0, y = 1, width = 8, height = 6
      properties = {
        title   = "Stations offline", region = local.dash_region, view = "timeSeries", stat = "Maximum", period = 60
        metrics = [[local.ns, "csms.stations.offline", "service.name", "comm-recon-coordinator"]]
        yAxis   = { left = { min = 0 } }
      }
    },
    {
      type = "metric", x = 8, y = 1, width = 8, height = 6
      properties = {
        title = "Sessions and reservations needing attention", region = local.dash_region, view = "timeSeries", stat = "Maximum", period = 60
        metrics = [
          [local.ns, "csms.sessions.incomplete", "service.name", "comm-recon-coordinator", { label = "incomplete sessions" }],
          [local.ns, "csms.reservations.pending_unsynced", "service.name", "comm-recon-coordinator", { label = "reservations not confirmed" }],
        ]
        yAxis = { left = { min = 0 } }
      }
    },
    {
      type = "metric", x = 16, y = 1, width = 8, height = 6
      properties = {
        title   = "Open incidents by type", region = local.dash_region, view = "timeSeries", stat = "Maximum", period = 300, stacked = true
        metrics = [for t, sev in local.incident_types : [local.ns, "csms.incidents.open", "type", t, "severity", sev, { label = "${t} (${sev})" }]]
        yAxis   = { left = { min = 0 } }
      }
    },
    {
      type = "metric", x = 0, y = 7, width = 12, height = 6
      properties = {
        title = "Outbox: unpublished commands and the age of the oldest", region = local.dash_region, view = "timeSeries", stat = "Maximum", period = 60
        metrics = [
          [local.ns, "csms.outbox.unpublished", "service.name", "comm-recon-coordinator", { label = "unpublished rows" }],
          [local.ns, "csms.outbox.oldest_age", "service.name", "comm-recon-coordinator", { label = "oldest age (s)", yAxis = "right" }],
        ]
      }
    },
    {
      type = "metric", x = 12, y = 7, width = 12, height = 6
      properties = {
        title = "Incidents opened and resolved", region = local.dash_region, view = "timeSeries", stat = "Sum", period = 300
        metrics = [
          [local.ns, "csms.incidents.opened", "service.name", "charging-control", { label = "opened" }],
          [local.ns, "csms.incidents.resolved", "service.name", "charging-control", { label = "resolved" }],
        ]
      }
    },
  ]

  widgets_p1 = [
    {
      type       = "text", x = 0, y = 13, width = 24, height = 1
      properties = { markdown = "# P1 CSMS reliability\nOCPP answers, queues, the Coordinator and contention. The availability SLI is an early-warning ratio, not a measured 99.9%." }
    },
    {
      type = "metric", x = 0, y = 14, width = 12, height = 6
      properties = {
        title = "Availability SLI (%)", region = local.dash_region, view = "timeSeries", period = 300
        metrics = [
          [{ expression = "IF(total >= ${var.availability_min_calls}, 100 * good / total, 100)", label = "availability SLI (%)", id = "sli" }],
          [{ expression = "good + bad", id = "total", visible = false }],
          [{ expression = "FILL(a, 0) + FILL(d, 0)", id = "good", visible = false }],
          [{ expression = "FILL(e1, 0) + FILL(e2, 0) + FILL(t, 0)", id = "bad", visible = false }],
          [local.ns, "csms.ocpp.call.total", "result", "accepted", { id = "a", stat = "Sum", visible = false }],
          [local.ns, "csms.ocpp.call.total", "result", "denied", { id = "d", stat = "Sum", visible = false }],
          [local.ns, "csms.ocpp.call.total", "result", "timeout", { id = "t", stat = "Sum", visible = false }],
          [local.ns, "csms.ocpp.call.total", "result", "callerror", "category", "dependency", { id = "e1", stat = "Sum", visible = false }],
          [local.ns, "csms.ocpp.call.total", "result", "callerror", "category", "internal", { id = "e2", stat = "Sum", visible = false }],
        ]
        yAxis       = { left = { min = 90, max = 100 } }
        annotations = { horizontal = [{ label = "alarm", value = var.availability_threshold_percent }] }
      }
    },
    {
      type = "metric", x = 12, y = 14, width = 12, height = 6
      properties = {
        title   = "Calls from stations by result", region = local.dash_region, view = "timeSeries", stat = "Sum", period = 300, stacked = true
        metrics = [for r in ["accepted", "denied", "callerror", "timeout"] : [local.ns, "csms.ocpp.call.total", "result", r, { label = r }]]
      }
    },
    {
      type = "metric", x = 0, y = 20, width = 12, height = 6
      properties = {
        title = "Time to answer synchronous calls (average and maximum, ms)", region = local.dash_region, view = "timeSeries", period = 300
        metrics = flatten([for t in ["BootNotification", "Authorize", "StartTransaction"] : [
          [local.ns, "csms.ocpp.call.duration", "messageType", t, { stat = "Average", label = "${t} avg" }],
          [local.ns, "csms.ocpp.call.duration", "messageType", t, { stat = "Maximum", label = "${t} max" }],
        ]])
      }
    },
    {
      type = "metric", x = 12, y = 20, width = 12, height = 6
      properties = {
        title = "Inbound queue: age at processing (s) and outcomes", region = local.dash_region, view = "timeSeries", period = 300
        metrics = concat(
          [[local.ns, "csms.inbound.message.age", "service.name", "charging-event-processor", { stat = "Maximum", label = "age max (s)", yAxis = "right" }]],
          [for o in ["applied", "duplicate", "buffered", "retry", "poison"] : [local.ns, "csms.inbound.outcome", "outcome", o, { stat = "Sum", label = o }]],
        )
      }
    },
    {
      type = "metric", x = 0, y = 26, width = 12, height = 6
      properties = {
        title = "Queues: oldest message age (s) and dead-letter depth", region = local.dash_region, view = "timeSeries", period = 60
        metrics = flatten([for k, q in var.queues : [
          ["AWS/SQS", "ApproximateAgeOfOldestMessage", "QueueName", q.name, { stat = "Maximum", label = "${k} oldest age" }],
          ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", q.dlq_name, { stat = "Maximum", label = "${k} DLQ depth", yAxis = "right" }],
        ]])
      }
    },
    {
      type = "metric", x = 12, y = 26, width = 12, height = 6
      properties = {
        title = "Coordinator loops: seconds since the last good tick", region = local.dash_region, view = "timeSeries", period = 60
        metrics = concat(
          [for l in local.heartbeat_loops : [{ expression = "TIME() - ${l}", label = l, id = "age_${l}" }]],
          [for l in local.heartbeat_loops : [local.ns, "csms.loop.last_success_timestamp", "loop", l, { id = l, stat = "Maximum", visible = false }]],
        )
        annotations = { horizontal = [{ label = "alarm", value = var.loop_stale_seconds }] }
      }
    },
    {
      type = "metric", x = 0, y = 32, width = 8, height = 6
      properties = {
        title = "Commands reaching a terminal state, and sweep moves", region = local.dash_region, view = "timeSeries", stat = "Sum", period = 300, stacked = true
        metrics = concat(
          [for s in ["Completed", "Rejected", "Failed", "Expired", "Indeterminate"] : [local.ns, "csms.command.terminal", "state", s, { label = s }]],
          [for c in ["expired", "indeterminate", "failed", "reservations_expired"] : [local.ns, "csms.sweep.moved", "category", c, { label = "sweep ${c}" }]],
        )
      }
    },
    {
      type = "metric", x = 8, y = 32, width = 8, height = 6
      properties = {
        title = "Contention: station lock wait (ms), optimistic conflicts, buffered 2.0.1 events", region = local.dash_region, view = "timeSeries", period = 300
        metrics = concat(
          [
            [local.ns, "csms.lock.station.wait", "service.name", "charging-control", { stat = "Maximum", label = "lockStation max (ms)" }],
            [local.ns, "csms.seq_gap.detected", "service.name", "charging-control", { stat = "Sum", label = "buffered events", yAxis = "right" }],
          ],
          [for t in ["access", "command", "reservation", "incident"] : [local.ns, "csms.lock.optimistic.conflicts", "type", t, { stat = "Sum", label = "conflicts ${t}", yAxis = "right" }]],
        )
      }
    },
    {
      type = "metric", x = 16, y = 32, width = 8, height = 6
      properties = {
        title = "Gateway: open sockets and connection events", region = local.dash_region, view = "timeSeries", period = 300
        metrics = concat(
          [[local.ns, "csms.gateway.sockets.active", "service.name", "ocpp-gateway", { stat = "Maximum", label = "open sockets" }]],
          [for o in ["connected", "disconnected", "rejected"] : [local.ns, "csms.gateway.connections.total", "outcome", o, { stat = "Sum", label = o, yAxis = "right" }]],
        )
      }
    },
  ]

  widgets_p2 = [
    {
      type       = "text", x = 0, y = 38, width = 24, height = 1
      properties = { markdown = "# P2 Infrastructure\nAWS-native metrics: ECS, load balancers, PostgreSQL, Redis." }
    },
    {
      type = "metric", x = 0, y = 39, width = 8, height = 6
      properties = {
        title = "ECS running vs desired tasks", region = local.dash_region, view = "timeSeries", period = 60
        metrics = flatten([for s in var.service_names : [
          ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", var.cluster_name, "ServiceName", s, { stat = "Minimum", label = "${s} running" }],
          ["ECS/ContainerInsights", "DesiredTaskCount", "ClusterName", var.cluster_name, "ServiceName", s, { stat = "Maximum", label = "${s} desired" }],
        ]])
      }
    },
    {
      type = "metric", x = 8, y = 39, width = 8, height = 6
      properties = {
        title = "ECS CPU and memory utilization (%)", region = local.dash_region, view = "timeSeries", period = 300, stat = "Average"
        metrics = flatten([for s in var.service_names : [
          ["AWS/ECS", "CPUUtilization", "ClusterName", var.cluster_name, "ServiceName", s, { label = "${s} cpu" }],
          ["AWS/ECS", "MemoryUtilization", "ClusterName", var.cluster_name, "ServiceName", s, { label = "${s} memory" }],
        ]])
      }
    },
    {
      type = "metric", x = 16, y = 39, width = 8, height = 6
      properties = {
        title = "Load balancers: 5xx answers", region = local.dash_region, view = "timeSeries", stat = "Sum", period = 300, stacked = true
        metrics = flatten([for k, lb in var.albs : [
          ["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count", "LoadBalancer", lb, { label = "${k} from the load balancer" }],
          ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", lb, { label = "${k} from targets" }],
        ]])
      }
    },
    {
      type = "metric", x = 0, y = 45, width = 12, height = 6
      properties = {
        title = "PostgreSQL: CPU (%), connections and free storage", region = local.dash_region, view = "timeSeries", period = 300
        metrics = [
          ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", var.db_identifier, { stat = "Average", label = "cpu %" }],
          ["AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", var.db_identifier, { stat = "Maximum", label = "connections" }],
          ["AWS/RDS", "FreeStorageSpace", "DBInstanceIdentifier", var.db_identifier, { stat = "Minimum", label = "free storage (bytes)", yAxis = "right" }],
        ]
      }
    },
    {
      type = "metric", x = 12, y = 45, width = 12, height = 6
      properties = {
        title = "Redis: memory and engine CPU (%)", region = local.dash_region, view = "timeSeries", period = 300
        metrics = flatten([for id in var.redis_cluster_ids : [
          ["AWS/ElastiCache", "DatabaseMemoryUsagePercentage", "CacheClusterId", id, { stat = "Maximum", label = "${id} memory" }],
          ["AWS/ElastiCache", "EngineCPUUtilization", "CacheClusterId", id, { stat = "Average", label = "${id} engine cpu" }],
        ]])
      }
    },
  ]
}

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = var.name
  dashboard_body = jsonencode({ widgets = concat(local.widgets_p0, local.widgets_p1, local.widgets_p2) })
}

output "dashboard_name" { value = aws_cloudwatch_dashboard.this.dashboard_name }
