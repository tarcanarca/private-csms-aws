variable "region" {
  description = "AWS region (decision pending; see ADR-0001)."
  type        = string
}
variable "profile" {
  description = "AWS profile to use"
  type        = string
}
variable "public_certificate_arn" {
  description = "ACM certificate for the public station WSS endpoint."
  type        = string
}
variable "internal_certificate_arn" {
  description = "ACM certificate for the internal ALB."
  type        = string
}
variable "internal_hostname" {
  description = "Hostname covered by internal_certificate_arn. A private Route 53 zone resolves it to the internal ALB inside the VPC, so the gateway can reach Charging Control over TLS."
  type        = string
}
variable "gateway_image" {
  description = "ECR image URI for the OCPP Gateway."
  type        = string
}
variable "control_image" {
  description = "ECR image URI for Charging Control."
  type        = string
}
variable "processor_image" {
  description = "ECR image URI for the Charging Event Processor. Seeds the first task definition only (ADR 0005)."
  type        = string
}
variable "coordinator_image" {
  description = "ECR image URI for the Command & Reconciliation Coordinator. Seeds the first task definition only (ADR 0005)."
  type        = string
}
variable "station_ingress_cidrs" {
  description = "CIDRs allowed to open station WebSockets. Defaults open because the station network is undecided."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}
variable "internal_client_cidrs" {
  description = "CIDRs (VPN / peered network) allowed to reach the internal ALB for the operator API."
  type        = list(string)
  default     = []
}
variable "db_multi_az" {
  type    = bool
  default = false # dev only; production environments must set true
}
variable "log_retention_days" {
  description = "CloudWatch Logs retention in days for service log groups."
  type        = number
  default     = 30
}
variable "paused" {
  description = "Idle-cost switch for dev. true scales ECS services to 0 and removes the NAT gateway and its Elastic IP. The database, ALBs, VPC, secrets and logs are kept. The RDS instance is stopped separately by scripts/pause-dev.sh, because aws_db_instance has no stop attribute."
  type        = bool
  default     = false
}
variable "ecs_desired_count" {
  description = "Task count per ECS service while not paused."
  type        = number
  default     = 2
}
variable "telemetry_enabled" {
  description = "Run the OpenTelemetry collector sidecar in every ECS task and turn on the application's telemetry (ADR 0010). It takes effect at the next deploy, because CD registers the task definition revisions (ADR 0005). Costs: X-Ray and CloudWatch Logs and metrics, and a larger task (1024 MiB instead of 512)."
  type        = bool
  default     = true
}
variable "trace_sample_ratio" {
  description = "Share of root traces recorded. Dev records everything; lower it before volume grows."
  type        = number
  default     = 1
}
variable "alert_email" {
  description = "Address subscribed to the alarm topic. null creates the topic without a subscription. The subscriber must confirm the email."
  type        = string
  default     = null
}
