terraform {
  required_version = ">= 1.5"

  required_providers {
    shell = {
      source  = "scottwinkler/shell"
      version = "1.7.10"
    }
  }
}

locals {
  host_dir   = pathexpand("~/lumen-tv")
  source_dir = abspath("${path.module}/..")
  app_files = sort(concat(
    ["Dockerfile", ".dockerignore", "docker-compose.yml", "docker-entrypoint.sh", "package.json", "package-lock.json"],
    [for f in fileset(local.source_dir, "server/**") : f if !can(regex("(^|/)(node_modules|coverage[^/]*|dist)/", f))],
    [for f in fileset(local.source_dir, "web/**") : f if !can(regex("(^|/)(node_modules|coverage[^/]*|dist)/", f))],
  ))
  revision = sha256(jsonencode({ for f in local.app_files : f => filesha256("${local.source_dir}/${f}") }))

  services = {
    boot  = { APP_REVISION = "" }
    app   = { APP_REVISION = local.revision }
    https = { APP_REVISION = "" }
  }
}

resource "shell_script" "vm" {
  working_directory = abspath(path.module)
  lifecycle_commands {
    create = "bash scripts/vm.sh reconcile"
    read   = "bash scripts/vm.sh read"
    update = "bash scripts/vm.sh reconcile"
    delete = "bash scripts/vm.sh unregister"
  }

  environment = {
    HOST_DIR  = local.host_dir
    VM_CPUS   = "4"
    MEMORY_MB = "1024"
    DISK_MB   = "102400"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "shell_script" "service" {
  for_each = local.services

  working_directory = abspath(path.module)
  lifecycle_commands {
    create = "bash scripts/services.sh reconcile"
    read   = "bash scripts/services.sh read"
    update = "bash scripts/services.sh reconcile"
    delete = "bash scripts/services.sh remove"
  }

  environment = merge(each.value, {
    HOST_DIR   = local.host_dir
    SOURCE_DIR = local.source_dir
    SERVICE    = each.key
    VM_UUID    = shell_script.vm.output.uuid
  })
}

output "vm_uuid" {
  value = shell_script.vm.output.uuid
}

output "https_url" {
  value = shell_script.service["https"].output.url
}
