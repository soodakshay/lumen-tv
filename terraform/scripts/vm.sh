#!/usr/bin/env bash
set -euo pipefail
umask 077

vm=lumen-tv
dir="$HOST_DIR/vm"
config="$dir/vms/$vm/$vm.vbox"
disk="$dir/vms/$vm/os.vdi"
seed="$dir/seed.iso"
ssh_forward='ssh,tcp,127.0.0.1,2223,,22'
app_forward='app,tcp,127.0.0.1,8787,,8787'

inspect() {
  info=$(VBoxManage showvminfo "$vm" --machinereadable)
  field() { awk -F '"' -v key="$1" '$0 ~ ("^" key "=") {print $2}' <<< "$info"; }
  uuid=$(field UUID)
  power=$(field VMState)
  cpus=$(awk -F= '/^cpus=/{print $2}' <<< "$info")
  memory=$(awk -F= '/^memory=/{print $2}' <<< "$info")
  forwards=$(awk -F '"' '/^Forwarding\(/ { print $2 }' <<< "$info" | sort)
  capacity=$(VBoxManage showmediuminfo disk "$disk" | awk '/^Capacity:/ {print $2}')
  test "$(field CfgFile)" = "$config"
  grep -Fxq "\"SATA-0-0\"=\"$disk\"" <<< "$info"
  grep -Fxq "\"SATA-1-0\"=\"$seed\"" <<< "$info"
  test "$(field nic1)" = nat
  test "$forwards" = "$(printf '%s\n' "$app_forward" "$ssh_forward")"
}

report() {
  printf '{"uuid":"%s","power":"%s","cpus":"%s","memory_mb":"%s","disk_mb":"%s"}\n' \
    "$uuid" "$power" "$cpus" "$memory" "$capacity"
}

case "$1" in
  read)
    if VBoxManage showvminfo "$vm" --machinereadable >/dev/null 2>&1; then
      inspect
      report
    fi
    ;;
  reconcile)
    if ! VBoxManage showvminfo "$vm" --machinereadable >/dev/null 2>&1; then
      if [[ -f "$config" ]]; then
        VBoxManage registervm "$config" >&2
      else
        mkdir -p "$dir/seed" "$dir/vms"
        if [[ ! -f "$dir/id_ed25519" ]]; then
          ssh-keygen -q -t ed25519 -N '' -C "$vm" -f "$dir/id_ed25519"
        fi
        sed "s|__SSH_PUBLIC_KEY__|$(< "$dir/id_ed25519.pub")|" cloud-init.yaml > "$dir/seed/user-data"
        printf 'instance-id: %s\nlocal-hostname: %s\n' "$vm" "$vm" > "$dir/seed/meta-data"
        xorriso -as mkisofs -quiet -output "$seed" -volid cidata -joliet -rock "$dir/seed/user-data" "$dir/seed/meta-data"
        image="$dir/noble.vmdk"
        if [[ ! -f "$image" ]]; then
          curl -fsSL --retry 3 https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.vmdk -o "$image.part"
          mv "$image.part" "$image"
        fi
        VBoxManage createvm --name "$vm" --ostype Ubuntu_64 --basefolder "$dir/vms" --register >&2
        VBoxManage modifyvm "$vm" --memory "$MEMORY_MB" --cpus "$VM_CPUS" --ioapic on --rtcuseutc on \
          --graphicscontroller vmsvga --nic1 nat --natpf1 "$ssh_forward" --natpf1 "$app_forward" \
          --boot1 disk --boot2 dvd --boot3 none --boot4 none >&2
        VBoxManage storagectl "$vm" --name SATA --add sata --controller IntelAhci --portcount 2 --bootable on >&2
        VBoxManage clonemedium disk "$image" "$disk" --format VDI >&2
        VBoxManage storageattach "$vm" --storagectl SATA --port 0 --device 0 --type hdd --medium "$disk" >&2
        VBoxManage storageattach "$vm" --storagectl SATA --port 1 --device 0 --type dvddrive --medium "$seed" >&2
      fi
    fi
    inspect
    if [[ "$capacity" -gt "$DISK_MB" ]]; then
      echo 'Refusing to shrink the VM disk.' >&2
      exit 1
    fi
    if [[ "$cpus:$memory:$capacity" != "$VM_CPUS:$MEMORY_MB:$DISK_MB" ]]; then
      if [[ "$power" != poweroff ]]; then
        echo 'Shut down Lumen TV cleanly before changing CPU, RAM, or disk size.' >&2
        exit 1
      fi
      VBoxManage modifyvm "$uuid" --memory "$MEMORY_MB" --cpus "$VM_CPUS" >&2
      if [[ "$capacity" -lt "$DISK_MB" ]]; then VBoxManage modifymedium disk "$disk" --resize "$DISK_MB" >&2; fi
    fi
    if [[ "$power" != running ]]; then VBoxManage startvm "$uuid" --type headless >&2; fi
    inspect
    report
    ;;
  unregister)
    inspect
    VBoxManage unregistervm "$uuid" >&2
    ;;
esac
