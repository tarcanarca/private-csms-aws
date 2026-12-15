# Dev pause and resume
Purpose: stop the hourly-billed parts of `dev` while it is idle, and restore them later.
Status: implemented in `environments/dev`. `terraform plan` was checked against the live `dev` state. The pause and resume scripts have not been run end to end (see section 6).
Related: [ENVIRONMENTS](ENVIRONMENTS.md), [RELIABILITY](RELIABILITY.md).

## 1. Commands
```bash
scripts/pause-dev.sh     # terraform apply -var-file=pause.tfvars, drain ECS, stop RDS
scripts/resume-dev.sh    # start RDS, wait until available, terraform apply -var-file=active.tfvars
```
Add `--yes` to pass `-auto-approve` to Terraform. Both scripts can be re-run. They read profile and region from `environments/dev/terraform.tfvars`. `AWS_PROFILE`, `AWS_REGION`, `DB_IDENTIFIER`, `ECS_CLUSTER` and `ECS_SERVICES` override the defaults. The coordinator service is added to the drain and stability waits automatically when it exists, so the scripts also work before it is applied.

Terraform only, without the database: `terraform apply -var-file=pause.tfvars` or `-var-file=active.tfvars` in `infrastructure/terraform/environments/dev`. Do not resume this way while RDS is stopped, because the tasks would start without a database.

Deployments: the `cd` workflow and `scripts/deploy-dev.sh` fail early while `dev` is paused (service `desiredCount` is 0 and RDS is stopped), because migrations cannot run. Resume first, then deploy. A resume uses the image the services run now, because Terraform ignores the service task definition ([ADR 0005](adr/0005-cd-owns-running-image.md)). `gateway_image`, `control_image` and `processor_image` in `terraform.tfvars` only seed the first creation of the services.

## 2. Resource classification
| Resource | Class | Paused behaviour |
|---|---|---|
| ECS services `ocpp-gateway`, `charging-control`, `charging-event-processor`, `comm-recon-coordinator` (Fargate) | a. scale to zero | `desired_count` 0 (`ecs_desired_count`, default 2, when active) |
| RDS `csms-dev` (PostgreSQL 16, single-AZ, `db.t4g.micro`) | a. stop in place | Stopped by the script. Never `count = 0`. Stays in Terraform state |
| NAT gateway and its Elastic IP (`nat_gateway_count`) | b. destroy and recreate | Removed. Private route tables lose their `0.0.0.0/0` route |
| Public ALB `csms-dev-public`, internal ALB `csms-dev-int` | c. kept | Billed hourly (about USD 0.0225/h each, eu-north-1 list price, unverified). See section 3 |
| VPC, subnets, internet gateway, route tables, security groups | c. kept | No hourly charge |
| IAM roles and policies, ECS cluster, task definitions | c. kept | No hourly charge |
| Secrets Manager secrets (`csms-dev/*`, `csms-db/database-url`, RDS master secret) | c. kept | Monthly charge per secret |
| ECR repositories, CloudWatch log groups | c. kept | Storage charge only |
| SQS queues `csms-dev-inbound`, `csms-dev-inbound-dlq` | c. kept | Billed per request, no hourly charge. Messages already queued stay until their retention (4 d, DLQ 14 d) and are processed after resume. While paused the gateway is down, so nothing new is enqueued |
| Secret `csms-dev/coordinator-database-url`, ElastiCache Redis `csms-dev-redis`, SQS `csms-dev-command-work` and its DLQ | c. kept | The secret has a monthly charge. ElastiCache is billed hourly and is not paused by `paused` (follow-up: decide whether to pause it). SQS as above |
| RDS storage (20 GB) and automated backups | c. kept | Still billed while stopped |
| SNS topic `csms-dev-alerts`, the CloudWatch alarms and dashboard `csms-dev`, the metrics log groups `/csms/<service>/metrics` (Phase 6) | c. kept | Alarms and the dashboard cost per alarm and per dashboard per month. Alarms that would fire because everything is stopped use `treat_missing_data = notBreaching` while `paused` is true (`modules/observability`). No telemetry is produced while the services are at 0 |

## 3. Why the ALBs stay
The ALB DNS name changes when an ALB is recreated. The public ALB name is the target of the station hostname, and the internal ALB name is the target of the `csms-dev.boodskii.eu` record that the gateway uses (`CONTROL_BASE_URL`). Neither DNS record is managed in this Terraform (the Route 53 zone is commented out in `main.tf`), so recreating an ALB would leave those records pointing at a deleted load balancer until someone edits them. Making the ALBs conditional needs those records under Terraform first.

While paused, both ALBs answer HTTP 503 (no healthy targets). Stations cannot connect.

## 4. NAT gateway notes
- The Elastic IP is released with the NAT gateway. A resumed `dev` has a new egress IP. Anything outside AWS that allowlists the old address must be updated.
- Terraform orders the private route table update before the ECS services (`egress_dependency`), so tasks do not start before the NAT route exists. The same ordering means the route is removed before the services are scaled to 0 on pause. Shutting-down tasks can therefore lose their last log lines. The scripts wait for the services to drain before stopping RDS.
- `aws_route_table.private` sets `route` as an attribute, with an empty list when paused. Omitting all `route` blocks does not remove routes (the attribute is optional and computed).

## 5. RDS limitations
- `aws_db_instance` has no stop attribute, so stop and start run through the AWS CLI in the scripts.
- AWS starts a stopped RDS instance again after 7 days. The instance then bills again until it is stopped. Re-run `scripts/pause-dev.sh`. An EventBridge rule on the RDS "started" event could automate this. It is not built.
- A stopped instance still bills for storage and backups. Instance hours stop.
- Current config: single-AZ (`db_multi_az = false`), no read replicas. Neither blocks stopping. AWS does not allow stopping an instance that has read replicas or is one. If `db_multi_az` is set to true later, stopping is still allowed for PostgreSQL, which is an assumption from AWS documentation, not checked here.
- Start and stop each take several minutes. Do not run `terraform apply` changes to `aws_db_instance` while it is stopped.
- Station connections are lost on pause. Stations reconnect with their normal backoff after resume.

## 6. Verification and assumptions
Checked:
- `terraform fmt -check -recursive` and `terraform validate`.
- `terraform plan` against a copy of the live `dev` state: `-var-file=active.tfvars` shows no changes. `-var-file=pause.tfvars` shows 0 to add, 4 to change (two ECS services, two private route tables), 2 to destroy (NAT gateway, Elastic IP).
- The script helpers read RDS and ECS status from the real account (read only).

Not checked:
- `apply` in either direction, and the resume plan from a paused state (create NAT and Elastic IP, restore route, scale to 2).
- The `stop-db-instance` and `start-db-instance` calls and the wait times.
- The AWS prices above.
