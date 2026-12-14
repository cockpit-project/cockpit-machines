import importlib.util
import json
import os
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    'install_machine', Path(__file__).resolve().parents[1] / 'src/scripts/install_machine.py')
assert SPEC is not None and SPEC.loader is not None
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)
HASH = '$6$testsalt$' + 'a' * 86
KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMnQ3sTz2x7m5iCx8XqNQY52cPwbKe3drzYv0Plj8WwK admin<&>'


class CloudProvisioning(unittest.TestCase):
    def args(self, **changes):
        return {'type': 'create', 'sourceType': 'cloud', 'startVm': True,
                'userLogin': 'sliceadmin', 'userPassword': '', 'rootPassword': '',
                'sshKeys': [KEY], 'sudoAccess': 'passwordless', 'cloudHostname': '',
                'vmName': 'slice-01', 'source': '/images/base<&>.img', 'os': 'ubuntu26.04',
                'extraArguments': '', 'connectionName': 'system', **changes}

    def test_key_only_administrator(self):
        config = INSTALL.cloud_config(self.args())
        self.assertEqual(config['users'], [{'name': 'sliceadmin', 'shell': '/bin/bash',
                                          'lock_passwd': True, 'ssh_authorized_keys': [KEY],
                                          'sudo': ['ALL=(ALL) NOPASSWD:ALL']}])
        self.assertTrue(config['disable_root'])
        self.assertFalse(config['ssh_pwauth'])
        self.assertNotIn('chpasswd', config)

    def test_console_password_is_explicitly_unlocked_and_hashed(self):
        config = INSTALL.cloud_config(self.args(userPassword=HASH))
        self.assertFalse(config['users'][0]['lock_passwd'])
        self.assertEqual(config['users'][0]['hashed_passwd'], HASH)
        self.assertNotIn('chpasswd', config)
        self.assertTrue(config['disable_root'])

    def test_non_administrator(self):
        config = INSTALL.cloud_config(self.args(sudoAccess='none'))
        self.assertNotIn('sudo', config['users'][0])

    def test_existing_requests_do_not_gain_privileges(self):
        args = self.args()
        del args['sudoAccess']
        self.assertNotIn('sudo', INSTALL.cloud_config(args)['users'][0])

    def test_hostname(self):
        self.assertEqual(INSTALL.cloud_config(self.args())['hostname'], 'slice-01')
        self.assertEqual(INSTALL.cloud_config(self.args(cloudHostname='guest-01'))['hostname'], 'guest-01')

    def test_root_password_remains_supported(self):
        config = INSTALL.cloud_config(self.args(rootPassword=HASH))
        self.assertFalse(config['disable_root'])
        self.assertEqual(config['chpasswd']['users'][0]['name'], 'root')

    def test_invalid_inputs_rejected(self):
        for changes in [{'userLogin': 'root'}, {'userLogin': 'name\nsudo: ALL'},
                        {'userLogin': '', 'userPassword': HASH}, {'userLogin': '', 'sshKeys': [KEY]},
                        {'sshKeys': []}, {'userPassword': 'plaintext'},
                        {'cloudHostname': 'bad name'}, {'sudoAccess': 'invalid'},
                        {'sudoAccess': 'password'},
                        {'sshKeys': ['ssh-ed25519 key\nruncmd: bad']}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                INSTALL.cloud_config(self.args(**changes))

    def test_seed_is_structured_private_and_removed(self):
        with INSTALL.prepare_cloud_init(self.args()) as params:
            self.assertEqual(params[0], '--cloud-init')
            files = dict(item.split('=', 1) for item in params[1].split(','))
            path = Path(files['user-data'])
            metadata_path = Path(files['meta-data'])
            metadata = json.loads(metadata_path.read_text())
            self.assertEqual(metadata['local-hostname'], 'slice-01')
            self.assertEqual(str(INSTALL.uuid.UUID(metadata['instance-id'])), metadata['instance-id'])
            self.assertEqual(os.stat(metadata_path).st_mode & 0o777, 0o600)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            text = path.read_text()
            self.assertTrue(text.startswith('#cloud-config\n'))
            self.assertEqual(json.loads(text.split('\n', 1)[1]), INSTALL.cloud_config(self.args()))
        self.assertFalse(path.exists())
        self.assertFalse(metadata_path.exists())

    def test_seed_cleanup_on_failure(self):
        with self.assertRaises(RuntimeError):
            with INSTALL.prepare_cloud_init(self.args()) as params:
                files = dict(item.split('=', 1) for item in params[1].split(','))
                path = Path(files['user-data'])
                metadata_path = Path(files['meta-data'])
                raise RuntimeError('virt-install failed')
        self.assertFalse(path.exists())
        self.assertFalse(metadata_path.exists())

    def test_no_seed_before_deferred_install(self):
        with INSTALL.prepare_cloud_init(self.args(startVm=False)) as params:
            self.assertEqual(params, [])
        with INSTALL.prepare_cloud_init(self.args(type='install', startVm=False)) as params:
            self.assertEqual(params[0], '--cloud-init')

    def test_deferred_metadata_roundtrip_and_cleanup(self):
        args = self.args(startVm=False, userPassword=HASH, cloudHostname='other-host',
                         userGroups=['sudo', 'operators'], setupScript='printf "%s" "<&>"\nid -u\n')
        captured = []

        def virsh(connection, command, filename):
            self.assertEqual((connection, command), ('system', 'define'))
            captured.append(Path(filename).read_bytes())

        with patch.object(INSTALL, 'args', args, create=True), patch.object(INSTALL, 'virsh', virsh):
            INSTALL.inject_metadata('<domain><metadata /></domain>')
        namespace = '{https://github.com/cockpit-project/cockpit-machines}'
        metadata = ET.fromstring(captured[0]).find('metadata').find(namespace + 'data')
        values = {element.tag.removeprefix(namespace): element.text for element in metadata}
        self.assertEqual(values['install_source'], args['source'])
        restored = self.args(type='install', startVm=False,
                             sshKeys=json.loads(values['ssh_keys']),
                             sudoAccess=values['sudo_access'],
                             userGroups=json.loads(values['user_groups']),
                             setupScript=values['setup_script'],
                             cloudHostname=values['cloud_hostname'], userPassword=values['user_password'])
        self.assertEqual(INSTALL.cloud_config(restored), INSTALL.cloud_config(args))
        with patch.object(INSTALL, 'args', restored, create=True), patch.object(INSTALL, 'virsh', virsh):
            INSTALL.inject_metadata(captured[0].decode())
        text = captured[-1].decode()
        self.assertNotIn(HASH, text)
        self.assertNotIn('ssh_keys', text)
        self.assertNotIn('setup_script', text)
        self.assertEqual(text.count('has_install_phase'), 2)

    def test_password_sudo_requires_authentication(self):
        config = INSTALL.cloud_config(self.args(sudoAccess='password', userPassword=HASH))
        self.assertEqual(config['users'][0]['sudo'], ['ALL=(ALL) PASSWD:ALL'])
        self.assertFalse(config['users'][0]['lock_passwd'])
        self.assertTrue(config['disable_root'])

    def test_groups_created_and_assigned(self):
        config = INSTALL.cloud_config(self.args(userGroups=['sudo', 'operators', 'sudo']))
        self.assertEqual(config['groups'], ['sudo', 'operators'])
        self.assertEqual(config['users'][0]['groups'], ['sudo', 'operators'])

    def test_empty_groups_do_not_override_image_groups(self):
        config = INSTALL.cloud_config(self.args(userGroups=[]))
        self.assertNotIn('groups', config)
        self.assertNotIn('groups', config['users'][0])

    def test_invalid_groups_rejected(self):
        for groups in ('sudo', [''], ['-bad'], ['sudo\nruncmd: bad'], ['has space'], [123],
                       ['$(touch /tmp/injected)'], ['sudo;id'], ['`id`'], ['sudo|id'], ['sudo&&id'], ['../root']):
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                INSTALL.cloud_config(self.args(userGroups=groups))
        with self.assertRaises(ValueError):
            INSTALL.cloud_config(self.args(userLogin='', sshKeys=[], userGroups=['operators']))

    def test_deferred_password_sudo(self):
        args = self.args(type='install', startVm=False, sudoAccess='password', userPassword=HASH)
        with INSTALL.prepare_cloud_init(args) as params:
            files = dict(item.split('=', 1) for item in params[1].split(','))
            config = json.loads(Path(files['user-data']).read_text().split('\n', 1)[1])
        self.assertEqual(config['users'][0]['sudo'], ['ALL=(ALL) PASSWD:ALL'])

    def test_setup_script_is_data_until_guest_execution(self):
        script = 'printf "%s" "$(id) & <tag>"\n#cloud-config\nruncmd: nope\n'
        config = INSTALL.cloud_config(self.args(setupScript=script))
        entry = config['write_files'][0]
        self.assertEqual(INSTALL.base64.b64decode(entry['content']).decode(), script)
        self.assertEqual(entry['owner'], 'root:root')
        self.assertEqual(entry['permissions'], '0700')
        self.assertEqual(config['runcmd'], [['/bin/bash', '-e', '/var/lib/cockpit-machines/setup.sh']])

    def test_blank_script_creates_no_execution(self):
        config = INSTALL.cloud_config(self.args(setupScript=' \n'))
        self.assertNotIn('write_files', config)
        self.assertNotIn('runcmd', config)
        with self.assertRaises(ValueError):
            INSTALL.cloud_config(self.args(setupScript='bad\x00data'))

    def test_cpu_topology_arguments(self):
        settings = {'max': 8, 'count': 4, 'sockets': 1, 'cores': 4, 'threads': 2, 'mode': 'host-passthrough'}
        self.assertEqual(INSTALL.prepare_cpu_params(settings),
                         ['--vcpus', '4,maxvcpus=8,sockets=1,cores=4,threads=2', '--cpu', 'mode=host-passthrough'])
        settings.update(mode='custom', model='Skylake-Client-noTSX-IBRS')
        self.assertEqual(INSTALL.prepare_cpu_params(settings)[-1], 'mode=custom,model=Skylake-Client-noTSX-IBRS')

    def test_cpu_injection_and_invalid_topology_rejected(self):
        settings = {'max': 2, 'count': 2, 'sockets': 1, 'cores': 2, 'threads': 1, 'mode': 'custom', 'model': 'qemu64'}
        for changes in ({'count': '2,cpuset=0'}, {'max': True}, {'cores': 3}, {'count': 3},
                        {'mode': 'host-model,check=none'}, {'model': 'qemu64,feature=bad'}, {'model': '$(id)'}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                INSTALL.prepare_cpu_params(dict(settings, **changes))

    def test_external_xml_entities_are_not_resolved(self):
        with self.assertRaises(ET.ParseError):
            ET.fromstring('<!DOCTYPE domain [<!ENTITY external SYSTEM "file:///etc/passwd">]><domain>&external;</domain>')


if __name__ == '__main__':
    unittest.main(defaultTest=CloudProvisioning.__name__)
