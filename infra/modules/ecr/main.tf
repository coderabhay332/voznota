variable "name_prefix" {}

resource "aws_ecr_repository" "backend" {
  name                 = "${var.name_prefix}-backend"
  image_tag_mutability = "MUTABLE"
  image_scanning_configuration { scan_on_push = true }
  tags = { Name = "${var.name_prefix}-backend" }
}

resource "aws_ecr_repository" "launcher" {
  name                 = "${var.name_prefix}-launcher"
  image_tag_mutability = "MUTABLE"
  image_scanning_configuration { scan_on_push = true }
  tags = { Name = "${var.name_prefix}-launcher" }
}

resource "aws_ecr_repository" "bot" {
  name                 = "${var.name_prefix}-bot"
  image_tag_mutability = "MUTABLE"
  image_scanning_configuration { scan_on_push = true }
  tags = { Name = "${var.name_prefix}-bot" }
}

# Lifecycle: keep last 10 images
resource "aws_ecr_lifecycle_policy" "bot" {
  repository = aws_ecr_repository.bot.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep last 10 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 10
      }
      action = { type = "expire" }
    }]
  })
}

output "backend_repo_url" { value = aws_ecr_repository.backend.repository_url }
output "launcher_repo_url" { value = aws_ecr_repository.launcher.repository_url }
output "bot_repo_url"      { value = aws_ecr_repository.bot.repository_url }
