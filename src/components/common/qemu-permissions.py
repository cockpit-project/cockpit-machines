#! /usr/bin/python3
# SPDX-License-Identifier: LGPL-2.1-or-later

import json
import sys

sys.path.insert(0, "/usr/share/virt-manager")
from virtinst import DeviceDisk, cli, diskbackend


def check(args):
    conn = cli.getConnection(f"qemu:///{args['connectionName']}")
    searchdata = DeviceDisk.check_path_search(conn, args["path"])
    return {"user": searchdata.user, "fixlist": searchdata.fixlist}


def fix(args):
    return diskbackend.set_dirs_searchable(args["fixlist"], args["user"])


args = json.loads(sys.stdin.read())
print(json.dumps({"check": check, "fix": fix}[args["action"]](args)))
