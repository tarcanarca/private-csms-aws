# Single-node ElastiCache for Redis: gateway lease and wakeup routing hints (ADR 0008 D2, D6).
# Settings come from infrastructure/config/redis.json through the environment (rule E1, docs/ENVIRONMENTS.md).
# Not applied until the owner decides to (ADR 0008 D6).
variable "name" { type = string }
variable "vpc_id" { type = string }
variable "subnet_ids" { type = list(string) }
variable "ingress_security_group_ids" {
  description = "Security groups allowed to reach Redis: the gateway and the command coordinator."
  type        = list(string)
}
variable "engine_version" { type = string }
variable "parameter_group_family" { type = string }
variable "node_type" { type = string }
variable "num_cache_nodes" {
  description = "Nodes in the replication group. 1 means no replica and no automatic failover."
  type        = number
  default     = 1
}
variable "port" {
  type    = number
  default = 6379
}
variable "maxmemory_policy" {
  description = "Must stay noeviction: leases must never be evicted. Rule E1 keeps the local container on the same value."
  type        = string
  default     = "noeviction"
}
variable "transit_encryption_enabled" {
  description = "TLS in transit. Clients then connect with rediss://."
  type        = bool
  default     = true
}
resource "aws_elasticache_subnet_group" "this" {
  name       = var.name
  subnet_ids = var.subnet_ids
}
resource "aws_security_group" "this" {
  name_prefix = "${var.name}-redis-"
  vpc_id      = var.vpc_id
  lifecycle { create_before_destroy = true }
}
resource "aws_vpc_security_group_ingress_rule" "redis" {
  count                        = length(var.ingress_security_group_ids) # count, not for_each: the IDs may be unknown until apply
  security_group_id            = aws_security_group.this.id
  referenced_security_group_id = var.ingress_security_group_ids[count.index]
  from_port                    = var.port
  to_port                      = var.port
  ip_protocol                  = "tcp"
}
resource "aws_elasticache_parameter_group" "this" {
  name   = "${var.name}-${var.parameter_group_family}" # the family is in the name: a new family needs a new group
  family = var.parameter_group_family
  parameter {
    name  = "maxmemory-policy"
    value = var.maxmemory_policy
  }
  lifecycle { create_before_destroy = true }
}
resource "aws_elasticache_replication_group" "this" {
  replication_group_id       = var.name
  description                = "${var.name} gateway leases and wakeups"
  engine                     = "redis"
  engine_version             = var.engine_version
  node_type                  = var.node_type
  port                       = var.port
  num_cache_clusters         = var.num_cache_nodes
  automatic_failover_enabled = var.num_cache_nodes > 1
  multi_az_enabled           = var.num_cache_nodes > 1
  parameter_group_name       = aws_elasticache_parameter_group.this.name
  subnet_group_name          = aws_elasticache_subnet_group.this.name
  security_group_ids         = [aws_security_group.this.id]
  transit_encryption_enabled = var.transit_encryption_enabled
  at_rest_encryption_enabled = true
  apply_immediately          = true
  tags                       = { Name = var.name }
}
output "endpoint" { value = aws_elasticache_replication_group.this.primary_endpoint_address }
output "port" { value = var.port }
# CloudWatch `CacheClusterId` dimension values (one per node).
output "member_cluster_ids" { value = aws_elasticache_replication_group.this.member_clusters }
output "security_group_id" { value = aws_security_group.this.id }
