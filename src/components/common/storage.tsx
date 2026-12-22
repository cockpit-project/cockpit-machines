/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2026 Red Hat, Inc.
 */

import cockpit from 'cockpit';
import React from 'react';
import * as python from "python.js";

import type { optString, ConnectionName, VM, VMDisk, StorageVolume } from '../../types';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { InputGroup } from '@patternfly/react-core/dist/esm/components/InputGroup/index.js';
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal/index.js';
import { Content, ContentVariants } from '@patternfly/react-core/dist/esm/components/Content/index.js';
import { List, ListItem } from '@patternfly/react-core/dist/esm/components/List/index.js';
import { fsinfo } from 'cockpit/fsinfo';
import { useDialogs, WithDialogs } from 'dialogs.js';

import { units, convertToUnit, getBestUnit, toReadableNumber } from '../../helpers.js';
import { appState } from '../../state';

import {
    DialogField,
    DialogHelperText,
    DialogDropdownSelect, DialogDropdownSelectObject,
    DialogTextInput,
    DialogErrorMessage,
    DialogActionButton,
    DialogCancelButton,
    useDialogState,
} from 'cockpit/dialog';

import { DialogFileChooserInput, FileChooserCollection } from "cockpit/react/FileChooser";

import { SizeInput, SizeValue } from './dialog';

import get_available_space_sh from "../vm/snapshots/get-available-space.sh";
import qemu_permissions_py from "./qemu-permissions.py";

const _ = cockpit.gettext;

function getDefaultLocation(connectionName: ConnectionName): string {
    for (const p of appState.storagePools) {
        if (p.name == "default" && p.connectionName == connectionName && p.type == "dir" && p.target && p.target.path)
            return p.target.path;
    }

    if (connectionName == "session" && appState.loggedUser)
        return appState.loggedUser.home + "/.local/share/libvirt/images";
    else
        return "/var/lib/libvirt/images";
}

export function getPoolCollections(connectionName: ConnectionName) {
    const res: FileChooserCollection[] = [];
    for (const p of appState.storagePools) {
        if (p.connectionName == connectionName && p.active) {
            res.push({
                label: cockpit.format(_("Pool \"$0\""), p.name),
                emptyLabel: _("Pool has no volumes"),
                list: async () => p.volumes.map(v => v.path).filter(p => typeof p == "string"),
            });
        }
    }
    return res;
}

async function getDefaultDiskImageName(baseName: string, location: string, format: string) {
    try {
        const info = await fsinfo(location, ["entries"], { superuser: "try" });
        if (info.entries) {
            for (let idx = 0; idx < 100; idx++) {
                const n = baseName + (idx ? "-" + String(idx) : "");
                if (!info.entries[n + "." + format])
                    return n;
            }
        }
    } catch (ex) {
        if (ex && typeof ex === "object" && "problem" in ex && ex.problem === "not-found")
            return baseName;

        console.log("Failed to list directory", ex);
    }

    return null;
}

export interface QemuPermissionProblems {
    user: string,
    fixlist: string[];
}

export async function checkQemuPermissions(connectionName: ConnectionName, path: string): Promise<QemuPermissionProblems | null> {
    const args = {
        action: "check",
        connectionName,
        path,
    };

    const res = await python.spawn(qemu_permissions_py, [], { superuser: "try", err: "message" }).input(JSON.stringify(args));
    const problems = JSON.parse(res);
    if (problems.fixlist.length === 0)
        return null;
    return problems;
}

export async function fixQemuPermissions(problems: QemuPermissionProblems) {
    const args = {
        action: "fix",
        user: problems.user,
        fixlist: problems.fixlist,
    };

    return await python.spawn(qemu_permissions_py, [], { superuser: "try", err: "message" }).input(JSON.stringify(args));
}

const QemuPermissionFixerDialog = ({
    connectionName,
    path,
    problems,
} : {
    connectionName: ConnectionName,
    path: string,
    problems: DialogField<QemuPermissionProblems | null>,
}) => {
    const Dialogs = useDialogs();

    const problemsData = problems.get();
    const dlg = useDialogState({});

    if (!problemsData)
        return;

    async function fix() {
        cockpit.assert(problemsData);
        await fixQemuPermissions(problemsData);
        problems.set_async(() => checkQemuPermissions(connectionName, path));
    }

    return (
        <Modal
            position="top"
            variant="medium"
            isOpen
            onClose={Dialogs.close}
        >
            <ModalHeader title={_("Hypervisor permissions")} />
            <ModalBody>
                <DialogErrorMessage dialog={dlg} />
                <Content component={ContentVariants.p}>
                    {
                        cockpit.format(
                            _("The user account $0 needs permission to search the following directories in order for the hypervisor to access $1:"),
                            problemsData.user,
                            path,
                        )
                    }
                </Content>
                <List>
                    { problemsData.fixlist.map((item, index) => <ListItem key={index}>{item}</ListItem>) }
                </List>
            </ModalBody>
            <ModalFooter>
                <DialogActionButton dialog={dlg} onClose={Dialogs.close} action={fix}>
                    {_("Grant permission")}
                </DialogActionButton>
                <DialogCancelButton dialog={dlg} onClose={Dialogs.close} />
            </ModalFooter>
        </Modal>
    );
};

const QemuPermissionFixerButton = ({
    connectionName,
    path,
    problems,
} : {
    connectionName: ConnectionName,
    path: string,
    problems: DialogField<QemuPermissionProblems | null>,
}) => {
    const Dialogs = useDialogs();

    return (
        <Button
            component="span"
            isInline
            variant="link"
            onClick={
                () => {
                    Dialogs.show(<QemuPermissionFixerDialog connectionName={connectionName} path={path} problems={problems} />);
                }
            }
        >
            {_("Details...")}
        </Button>
    );
};

export const QemuPermissionWarning = ({
    connectionName,
    path,
    problems
} : {
    connectionName: ConnectionName,
    path: string,
    problems: DialogField<QemuPermissionProblems | null>,
}) => {
    return (
        <>
            {_("Location might not be accessible by the hypervisor.")}
            {"\n"}
            <WithDialogs>
                <QemuPermissionFixerButton connectionName={connectionName} path={path} problems={problems} />
            </WithDialogs>
        </>
    );
};

export interface CreateNewValue {
    connectionName: ConnectionName;
    defaultLocation: string;
    location: string;
    name: {
        base: string;
        format: string;
    };
    size: SizeValue;
    exists: boolean;
    available_space: number | null;
    permissionProblems: QemuPermissionProblems | null;
}

async function get_available_space(path: string, superuser: boolean): Promise<number | null> {
    if (!path)
        return null;

    try {
        const output = await cockpit.script(get_available_space_sh, [path], superuser ? { superuser: "require" } : { });
        const info = JSON.parse(output);
        return info.free * info.unit;
    } catch {
        // channel has already logged the error
        return null;
    }
}

export async function init_CreateNew(defaultBaseName: string, connectionName: ConnectionName): Promise<CreateNewValue> {
    const defaultFormat = "qcow2";
    const defaultLocation = getDefaultLocation(connectionName);
    const uniqueDefaultName = await getDefaultDiskImageName(defaultBaseName, defaultLocation, defaultFormat);
    const defaultName = uniqueDefaultName || defaultBaseName;
    return {
        connectionName,
        defaultLocation,
        location: defaultLocation,
        name: {
            base: defaultName,
            format: defaultFormat,
        },
        size: { size: "1", unit: units.GiB.name },
        exists: !!defaultBaseName && !uniqueDefaultName,
        available_space: await get_available_space(defaultLocation, connectionName == "system"),
        permissionProblems: await checkQemuPermissions(connectionName, defaultLocation),
    };
}

export function validate_CreateNew(field: DialogField<CreateNewValue>) {
    field.sub("size").validate(size => {
        const val = Number(size.size);
        if (Number.isNaN(val))
            return _("Size must be a number");
        if (val === 0)
            return _("Size must not be 0");
    });
}

export const CreateNew = ({
    field,
    warning,
} : {
    field: DialogField<CreateNewValue>,
    warning?: React.ReactNode,
}) => {
    const { connectionName, defaultLocation, exists, available_space, permissionProblems } = field.get();

    async function changed() {
        field.get_async(async (value, signal) => {
            let exists = false;
            try {
                const pathname = value.location + "/" + value.name.base + "." + value.name.format;
                const info = await fsinfo(pathname, ["type"], { superuser: "try" });
                exists = !!info.type;
            } catch (ex) {
                console.warn("Failed to check for file existence", String(ex));
            }

            if (!signal.aborted)
                field.sub("exists").set(exists);
        });
    }

    async function location_changed(path: string) {
        changed();
        field.sub("available_space").set_async(
            async () => await get_available_space(path, connectionName == "system")
        );
        field.sub("permissionProblems").set_async(
            async () => await checkQemuPermissions(connectionName, path)
        );
    }

    async function makeUnique() {
        field.set_async(async value => {
            const newDefaultName = await getDefaultDiskImageName(value.name.base, value.location, value.name.format);
            if (newDefaultName)
                return { ...value, name: { ...value.name, base: newDefaultName }, exists: false };
            return value;
        });
    }

    let explanation;
    if (available_space) {
        const bestUnit = getBestUnit(available_space, units.B);
        explanation = cockpit.format(
            _("$0 $1 available at selected location"),
            toReadableNumber(convertToUnit(available_space, units.B, bestUnit)),
            bestUnit.name,
        );
    }

    console.log("PROBLEMS", permissionProblems);

    return (
        <>
            <DialogFileChooserInput
                label={_("Location")}
                field={field.sub("location", location_changed)}
                warning={
                    permissionProblems
                        ? (
                            <QemuPermissionWarning
                                connectionName={connectionName}
                                path={field.sub("location").get()}
                                problems={field.sub("permissionProblems")}
                            />
                        )
                        : null
                }
                fileChooserProps={
                    {
                        title: _("Select the location of the new disk image"),
                        onlyDirectories: true,
                        shortcuts: [
                            { label: _("Default location"), path: defaultLocation },
                        ],
                        superuser: "try",
                    }
                }
            />
            <FormGroup
                label={_("Name and format")}
            >
                <InputGroup>
                    <DialogTextInput
                        field={field.sub("name").sub("base", changed)}
                    />
                    <DialogDropdownSelectObject
                        className="ct-machines-select-format"
                        field={field.sub("name").sub("format", changed)}
                        options={["qcow2", "raw"]}
                    />
                </InputGroup>
                <DialogHelperText
                    field={field.sub("name")}
                    warning={
                        exists &&
                            <>
                                {_("File exists already and will be overwritten.")}
                                {"\n"}
                                <Button
                                    component="span"
                                    isInline
                                    variant="link"
                                    onClick={makeUnique}
                                >
                                    {_("Change to unused name")}
                                </Button>
                            </>
                    }
                    explanation={_("Leave empty to generate name automatically")}
                />
            </FormGroup>
            <SizeInput
                label={_("Size")}
                field={field.sub("size")}
                max={Infinity}
                warning={warning}
                explanation={explanation}
            />
        </>
    );
};

export async function createNewDiskImageLocation(values: CreateNewValue): Promise<void> {
    await cockpit.spawn(
        ["mkdir", "-p", "--", values.location],
        { superuser: values.connectionName === "system" ? "require" : null, err: "message" }
    );
}

export async function getNewDiskImagePath(values: CreateNewValue, baseName?: string): Promise<string> {
    let base: string | null = values.name.base;
    if (!base && baseName)
        base = await getDefaultDiskImageName(baseName, values.location, values.name.format);
    if (!base)
        throw new Error("Can not find unused disk image file name");
    return values.location + "/" + base + "." + values.name.format;
}

export async function createNewDiskImage(values: CreateNewValue, baseName?: string): Promise<string> {
    await createNewDiskImageLocation(values);
    const size = convertToUnit(values.size.size, values.size.unit, 'B');
    const path = await getNewDiskImagePath(values, baseName);
    await cockpit.spawn(
        ["qemu-img", "create", "-f", values.name.format, "--", path, String(size)],
        { superuser: values.connectionName === "system" ? "require" : null, err: "message" }
    );

    return path;
}

interface ImageFileInfo {
    format: string;
    usesBackingFile: boolean;
}

async function getImageFileInfo(file: string): Promise<ImageFileInfo> {
    const file_header = await cockpit.spawn(
        ["head", "--bytes=16", file],
        { binary: true, err: "message", superuser: "try" }
    );

    // https://git.qemu.org/?p=qemu.git;a=blob;f=docs/interop/qcow2.txt
    let result;
    if (file_header[0] == 81 && file_header[1] == 70 &&
        file_header[2] == 73 && file_header[3] == 251) {
        result = {
            format: "qcow2",
            // All zeros, no backing file offset
            usesBackingFile: !file_header.slice(8).every(bytes => bytes === 0),
        };
    } else {
        result = {
            format: "raw",
            usesBackingFile: false,
        };
    }

    return result;
}

function find_volume(connectionName: ConnectionName, poolName: optString, volumeName: optString): StorageVolume | null {
    if (!poolName || !volumeName)
        return null;

    for (const pool of appState.storagePools) {
        if (pool.connectionName === connectionName && pool.name === poolName) {
            for (const volume of pool.volumes) {
                if (volume.name === volumeName)
                    return volume;
            }
        }
    }

    return null;
}

async function getPathUse(path: string): Promise<null | { vm: VM, disk: VMDisk }> {
    for (const vm of await appState.getVms()) {
        for (const disk of Object.values(vm.disks)) {
            if (disk.type == "file" && disk.source.file == path)
                return { vm, disk };
            if (disk.type == "block" && disk.source.dev == path)
                return { vm, disk };
            if (disk.type == "volume") {
                const vol = find_volume(vm.connectionName, disk.source.pool, disk.source.volume);
                if (vol && vol.path === path)
                    return { vm, disk };
            }
        }
    }

    return null;
}

export interface UseExistingValue {
    file: string,
    device: "disk" | "cdrom",
    format: string,
    defaultLocation: string,
    collections: FileChooserCollection[],
    inUse: string | null,
}

export function init_UseExisting(connectionName: ConnectionName): UseExistingValue {
    return {
        file: "",
        device: "disk",
        format: "",
        defaultLocation: getDefaultLocation(connectionName),
        collections: getPoolCollections(connectionName),
        inUse: null,
    };
}

export function validate_UseExisting(field: DialogField<UseExistingValue>) {
    field.sub("file").validate_async(async (file, signal) => {
        if (!file)
            return _("Path cannot be empty");

        try {
            const { format, usesBackingFile } = await getImageFileInfo(file);
            if (!signal.aborted)
                field.sub("format").set(format);

            if (usesBackingFile)
                return _("Importing an image with a backing file is unsupported");
        } catch {
            return _("Can't read file");
        }
    });
}

export const UseExisting = ({
    field,
    hideDeviceRow,
    warning,
} : {
    field: DialogField<UseExistingValue>,
    hideDeviceRow?: boolean,
    warning?: React.ReactNode,
}) => {
    function file_changed(val: string) {
        if (val.endsWith(".iso"))
            field.sub("device").set("cdrom");
        field.sub("inUse").set_async(async () => {
            const use = await getPathUse(val);
            if (use)
                return cockpit.format(_("Disk image is already in use by $0 for $1"), use.vm.name, use.disk.target);
            else
                return null;
        });
    }

    const { defaultLocation, collections, inUse } = field.get();

    return (
        <>

            <DialogFileChooserInput
                field={field.sub("file", file_changed)}
                label={_("Disk image")}
                placeholder={_("Path to disk image file on host's file system")}
                warning={inUse || warning}
                fileChooserProps={
                    {
                        title: _("Select disk image"),
                        filters: [
                            {
                                label: _("Disk images"),
                                filter: (name, type) => (type == "reg" && !!name.match("\\.(iso|qcow2|raw)$")) || type == "blk",
                            }
                        ],
                        shortcuts: [
                            { label: _("Default location"), path: defaultLocation },
                        ],
                        collections,
                        superuser: "try",
                    }
                }
            />
            {
                !hideDeviceRow &&
                    <DialogDropdownSelect
                        label={_("Device type")}
                        field={field.sub("device")}
                        options={
                            [
                                { value: "disk", label: _("Disk") },
                                { value: "cdrom", label: _("CD/DVD drive") },
                            ]
                        }
                    />
            }
        </>
    );
};
