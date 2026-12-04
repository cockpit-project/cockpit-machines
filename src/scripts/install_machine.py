#! /usr/bin/python3
# SPDX-License-Identifier: LGPL-2.1-or-later

import base64
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import traceback
import uuid
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from urllib.parse import urlparse


def virsh(connection, *args):
    cmd = ("virsh", "-c", f"qemu:///{connection}", *args)
    logging.debug("Running virsh command: %s", ' '.join(cmd))
    return subprocess.check_output(cmd)


def assert_vm_exists(connection, name):
    # This function should never raise Exception
    try:
        subprocess.check_call(["virsh", "-c", f"qemu:///{connection}", "domuuid", name])
    except subprocess.CalledProcessError:
        logging.error("VM disappeared while being created")
        raise


def get_graphics_capabilies(connection):
    capabilities = virsh(connection, 'domcapabilities')

    root = ET.ElementTree(ET.fromstring(capabilities))
    graphics = root.find('devices').find('graphics')
    supported = graphics.get('supported')

    consoles = []
    if supported == 'yes':
        for value in graphics.find('enum').findall('value'):
            consoles.append(value.text)

    logging.debug('get_graphics_capabilies: %s', ', '.join(consoles))
    return consoles


def prepare_graphics_params(connection):
    graphics_cap = get_graphics_capabilies(connection)
    params = []
    if 'vnc' in graphics_cap:
        params += ['--graphics', 'vnc']
    else:
        params += ['--graphics', 'none']
    return params


@contextmanager
def prepare_unattended(args):
    params = []
    if args['type'] == 'create' and args['unattended']:
        params.append("--unattended")

        unattended_params = [f"profile={args['profile']}"]

        if args['rootPassword']:
            root_pass_file = tempfile.NamedTemporaryFile(
                prefix="cockpit-machines-",
                suffix="-admin-password",
                mode='w+'
            )
            root_pass_file.write(args['rootPassword'])
            root_pass_file.flush()
            unattended_params.append(f"admin-password-file={root_pass_file.name}")

        if args['userLogin']:
            unattended_params.append(f"user-login={args['userLogin']}")

        if args['userPassword']:
            user_pass_file = tempfile.NamedTemporaryFile(
                prefix="cockpit-machines-",
                suffix="-user-password",
                mode='w+'
            )
            user_pass_file.write(args['userPassword'])
            user_pass_file.flush()
            unattended_params.append(f"user-password-file={user_pass_file.name}")

        params.append(",".join(unattended_params))

    yield params


def cloud_config(args):
    username = args.get('userLogin')
    password = args.get('userPassword')
    root_password = args.get('rootPassword')
    keys = args.get('sshKeys') or []
    sudo_access = args.get('sudoAccess', 'none')
    groups = args.get('userGroups', [])
    if not isinstance(groups, list) or any(
        not isinstance(group, str) or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', group) for group in groups
    ):
        raise ValueError('Groups must be a list of Linux group names')
    groups = list(dict.fromkeys(groups))
    if groups and not username:
        raise ValueError('Groups require a user login')
    hostname = args.get('cloudHostname') or args['vmName']
    if not re.fullmatch(r'[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?', hostname):
        raise ValueError('Hostname must be a valid single DNS label')
    if username and (username == 'root' or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', username)):
        raise ValueError('User login must be a valid non-root Linux username')
    if not username and (password or keys):
        raise ValueError('User credentials require a user login')
    if username and not (password or keys):
        raise ValueError('User login requires a password or SSH key')
    if sudo_access not in ('passwordless', 'password', 'none'):
        raise ValueError('Invalid sudo access option')
    if sudo_access == 'password' and not password:
        raise ValueError('Sudo with password requires a user password')
    if not isinstance(keys, list) or any(not isinstance(key, str) or '\n' in key or '\r' in key for key in keys):
        raise ValueError('SSH keys must be single-line strings')
    for value in (password, root_password):
        if value and not re.fullmatch(r'\$[56]\$(?:rounds=[0-9]+\$)?[./a-zA-Z0-9]{1,16}\$[./a-zA-Z0-9]+', value):
            raise ValueError('Cloud passwords must be crypt hashes')
    config = {
        'hostname': hostname,
        'preserve_hostname': False,
        'manage_etc_hosts': True,
        'disable_root': not bool(root_password),
        'ssh_pwauth': bool(password or root_password),
    }
    setup_script = args.get('setupScript', '')
    if not isinstance(setup_script, str) or '\x00' in setup_script:
        raise ValueError('Setup script must be text without NUL characters')
    if setup_script.strip():
        path = '/var/lib/cockpit-machines/setup.sh'
        config['write_files'] = [{'path': path, 'owner': 'root:root', 'permissions': '0700',
                                  'encoding': 'b64', 'content': base64.b64encode(setup_script.encode()).decode()}]
        config['runcmd'] = [['/bin/bash', '-e', path]]
    if username:
        user = {'name': username, 'shell': '/bin/bash', 'lock_passwd': not bool(password)}
        if password:
            user['hashed_passwd'] = password
        if groups:
            config['groups'] = groups
            user['groups'] = groups
        if keys:
            user['ssh_authorized_keys'] = keys
        if sudo_access == 'passwordless':
            user['sudo'] = ['ALL=(ALL) NOPASSWD:ALL']
        elif sudo_access == 'password':
            user['sudo'] = ['ALL=(ALL) PASSWD:ALL']
        config['users'] = [user]
    if root_password:
        config['chpasswd'] = {'users': [{'name': 'root', 'password': root_password, 'type': 'hash'}], 'expire': False}
    return config


@contextmanager
def prepare_cloud_init(args):
    if args['sourceType'] != 'cloud' or not (args['type'] == 'install' or args['startVm']):
        yield []
        return
    config = cloud_config(args)
    with (tempfile.NamedTemporaryFile(prefix="cockpit-machines-", suffix="-user-data", mode='w+') as user_data_file,
          tempfile.NamedTemporaryFile(prefix="cockpit-machines-", suffix="-meta-data", mode='w+') as meta_data_file):
        user_data_file.write("#cloud-config\n")
        json.dump(config, user_data_file)
        user_data_file.flush()
        json.dump({'instance-id': str(uuid.uuid4()), 'local-hostname': config['hostname']}, meta_data_file)
        meta_data_file.flush()
        yield ['--cloud-init', f'user-data={user_data_file.name},meta-data={meta_data_file.name}']


def prepare_installation_source(args):
    params = []
    only_define = args['type'] == 'create' and not args['startVm']
    if only_define:
        params.append("--print-xml=1")
        return params

    if args['sourceType'] == "pxe":
        params += ['--pxe', '--network', args['source']]
    elif args['sourceType'] == "os":
        params += ['--install', f"os={args['os']}"]
        if args['extraArguments']:
            params += ['--extra-args', args['extraArguments']]
    elif args['sourceType'] in ['disk_image', 'cloud']:
        params.append("--import")
    elif ((args['source'][0] == '/' and os.path.isfile(args['source'])) or
            (args['sourceType'] == 'url' and urlparse(args['source']).path.endswith(".iso"))):
        params += ['--cdrom', args['source']]
    else:
        params += ['--location', args['source']]
        if args['extraArguments']:
            params += ['--extra-args', args['extraArguments']]

    return params


def prepare_cpu_params(settings):
    if not isinstance(settings, dict):
        raise ValueError('CPU settings must be an object')
    for name in ('max', 'count', 'sockets', 'cores', 'threads'):
        if type(settings.get(name)) is not int or not 1 <= settings[name] <= 65535:
            raise ValueError('CPU counts must be positive integers')
    topology_count = settings['sockets'] * settings['cores'] * settings['threads']
    if settings['count'] > settings['max'] or topology_count != settings['max']:
        raise ValueError('CPU count and topology must match the maximum')
    mode = settings.get('mode')
    if mode not in ('host-model', 'host-passthrough', 'custom'):
        raise ValueError('Invalid CPU mode')
    cpu = f'mode={mode}'
    if mode == 'custom':
        model = settings.get('model')
        if not isinstance(model, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.+-]*', model):
            raise ValueError('Invalid CPU model')
        cpu += f',model={model}'
    vcpus = (f"{settings['count']},maxvcpus={settings['max']},sockets={settings['sockets']},"
             f"cores={settings['cores']},threads={settings['threads']}")
    return ['--vcpus', vcpus, '--cpu', cpu]


@contextmanager
def prepare_virt_install_params(args):
    with prepare_unattended(args) as unattended_params, prepare_cloud_init(args) as cloud_init_params:
        params = [
            "virt-install",
            "--connect", f"qemu:///{args['connectionName']}",
            "--quiet",
            "--os-variant", args['os']
        ]

        if args['type'] == 'install':
            params += ['--reinstall', args['vmName']]
        else:
            params += [
                "--memory", str(args['memorySize']),
                "--name", args['vmName']
            ]

        if 'storagePool' in args and args['storagePool'] not in ['NewVolumeQCOW2', 'NewVolumeRAW']:
            params += ["--check", "path_in_use=off"]

        if args['sourceType'] != 'disk_image':
            params += ["--wait", "-1"]

        if args['type'] == 'install' or args['startVm']:
            params.append("--noautoconsole")

        # Disks
        if args['type'] != 'install':
            params.append("--disk")

            if args['sourceType'] == 'disk_image':
                disk = f"{args['source']},device=disk"
            elif args['storagePool'] == 'NoStorage':
                disk = "none"
            else:
                if args['storagePool'] not in ['NewVolumeQCOW2', 'NewVolumeRAW']:
                    disk = f"vol={args['storagePool']}/{args['storageVolume']}"
                else:
                    disk = f"size={args['storageSize']}"
                    if args['storagePool'] == 'NewVolumeQCOW2':
                        disk += ",format=qcow2"
                    elif args['storagePool'] == 'NewVolumeRAW':
                        disk += ",format=raw"
                if args['sourceType'] == "cloud":
                    disk += f",backing_store={args['source']}"
            params.append(disk)

        # Consoles
        if args['type'] != "install":
            params += prepare_graphics_params(args['connectionName'])

        # Installation media
        params += prepare_installation_source(args)

        # VCPUs
        if args.get('cpuSettings') is not None:
            params += prepare_cpu_params(args['cpuSettings'])
        elif 'vcpu' in args:
            params += ['--vcpus', args['vcpu']]

        # Firmware
        if 'firmware' in args:
            params += ['--boot', args['firmware']]

        params += unattended_params
        params += cloud_init_params

        logging.debug(params)

        yield params


def create_vm(args):
    with prepare_virt_install_params(args) as params:
        xml = subprocess.check_output(params)

    if args['startVm']:
        try:
            assert_vm_exists(args['connectionName'], args['vmName'])

            xml = virsh(args['connectionName'], "dumpxml", "--inactive", args['vmName'])
        except subprocess.CalledProcessError:
            logging.info("The VM got deleted while being installed")
            logging.info(traceback.format_exc())
            sys.exit(0)

    xml_last_phase = xml.strip().split(b'\n\n')[-1]
    # Get last step only - virt-install can output 1 or 2 steps
    inject_metadata(xml_last_phase.decode())


def install_vm(args):
    prevXML = virsh(args['connectionName'], "dumpxml", args['vmName'])

    with prepare_virt_install_params(args) as params:
        try:
            subprocess.check_output(params)
        except subprocess.CalledProcessError as e:
            logging.exception(e)
            # If virt-install returned non-zero return code, redefine
            # the VM so that we get back the metadata which enable the 'Install'
            # button, so that the user can re-attempt installation
            with tempfile.NamedTemporaryFile() as file:
                logging.debug("virt-install failed, redefining to re-enable the 'Install' button")
                file.write(prevXML)
                file.flush()
                virsh(args['connectionName'], "define", file.name)
            raise e

        assert_vm_exists(args['connectionName'], args['vmName'])

        xml = virsh(args['connectionName'], "dumpxml", "--inactive", args['vmName'])

        inject_metadata(xml.decode())


def inject_metadata(xml):
    # Register used namespaces
    ns = {"cockpit_machines": "https://github.com/cockpit-project/cockpit-machines"}
    ET.register_namespace("cockpit_machines", ns["cockpit_machines"])
    ET.register_namespace("libosinfo", "http://libosinfo.org/xmlns/libvirt/domain/1.0")

    # ET.fromstring() already wants UTF-8 encoded bytes
    root = ET.fromstring(xml)
    metadata = root.find('metadata')
    cockpit_machines_metadata = metadata.find('cockpit_machines:data', ns)
    if cockpit_machines_metadata is not None:
        metadata.remove(cockpit_machines_metadata)

    has_install_phase = "true"
    # VM does not have a pending install phase (visible Install button in the UI) if:
    # - The script is called from the 'Install' button
    # - The script is called from the 'Create' dialog and the VM is started (installer will run)
    # - The script is called from the 'Import' dialog
    if args['type'] == 'install' or args['startVm'] or args['sourceType'] == 'disk_image':
        has_install_phase = "false"

    values = {
        'has_install_phase': has_install_phase,
        'install_source_type': args['sourceType'],
        'install_source': args['source'],
        'os_variant': args['os'],
    }
    if has_install_phase == "true" and args['sourceType'] == 'cloud':
        if args['rootPassword']:
            values['root_password'] = args['rootPassword']
        if args['userLogin']:
            values['user_login'] = args['userLogin']
        if args['userPassword']:
            values['user_password'] = args['userPassword']
        values['ssh_keys'] = json.dumps(args.get('sshKeys') or [])
        values['sudo_access'] = args.get('sudoAccess', 'none')
        values['user_groups'] = json.dumps(args.get('userGroups', []))
        values['setup_script'] = args.get('setupScript', '')
        values['cloud_hostname'] = args.get('cloudHostname') or args['vmName']

    if args['extraArguments']:
        values['extra_arguments'] = args['extraArguments']

    cockpit_machines_metadata_new = ET.Element(f"{{{ns['cockpit_machines']}}}data")
    for key, value in values.items():
        ET.SubElement(cockpit_machines_metadata_new, f"{{{ns['cockpit_machines']}}}{key}").text = value
    metadata.append(cockpit_machines_metadata_new)

    updated_xml = ET.tostring(root)

    with tempfile.NamedTemporaryFile() as file:
        file.write(updated_xml)
        file.flush()
        virsh(args['connectionName'], "define", file.name)


if __name__ == '__main__':
    logging.basicConfig(level=logging.ERROR, format='%(message)s')
    args = json.loads(sys.stdin.read(), strict=False)
    if args['type'] == 'create':
        create_vm(args)
    elif args['type'] == 'install':
        install_vm(args)
    else:
        raise NotImplementedError("unknown type " + args['type'])
