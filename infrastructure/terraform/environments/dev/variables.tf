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
variable "github_oidc_subject_prefix" {
  description = "Prefix of the GitHub OIDC sub claim for this repository. Repositories with immutable subjects use repo:<owner>@<owner_id>/<repo>@<repo_id>; older ones use repo:<owner>/<repo>. Read it with: gh api repos/<owner>/<repo>/actions/oidc/customization/sub (field sub_claim_prefix)."
  type        = string
  default     = "repo:tarcanarca@12894444/private-csms-aws@1462937130"
}
variable "create_github_oidc_provider" {
  description = "Create the GitHub Actions OIDC provider. Set false if the AWS account already has one for https://token.actions.githubusercontent.com (an account can have only one)."
  type        = bool
  default     = true
}
