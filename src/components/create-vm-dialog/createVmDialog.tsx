/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React, { useState } from 'react';

import type { ConnectionName, CPUSettings, DomainCapabilities, OSInfo } from '../../types';
import { useDialogs } from 'dialogs';

import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Form, FormGroup, FormSection } from "@patternfly/react-core/dist/esm/components/Form";
import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import {
    Modal, ModalBody, ModalFooter, ModalHeader
} from '@patternfly/react-core/dist/esm/components/Modal';
import { Tab, TabTitleText, Tabs } from "@patternfly/react-core/dist/esm/components/Tabs";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner";

import cockpit from 'cockpit';
import {
    isEmpty,
    convertToUnit,
    units,
} from "../../helpers.js";

import {
    LOCAL_INSTALL_MEDIA_SOURCE,
    CLOUD_IMAGE,
    DOWNLOAD_AN_OS,
    EXISTING_DISK_IMAGE_SOURCE,
    needsRHToken,
} from "./createVmDialogUtils.js";

import { domainCreate, domainGetCapabilities } from '../../libvirtApi/domain.js';
import { CPUDialog } from '../vm/overview/cpuModal';
import { storagePoolRefresh, storagePoolGetAll } from '../../libvirtApi/storagePool.js';
import { getOsInfoList } from '../../libvirtApi/common.js';
import { appState } from '../../state';

import {
    useDialogState_async, DialogState,
    DialogErrorMessage,
    DialogTextInput,
    DialogActionButton, DialogCancelButton
} from 'cockpit/dialog';

import { DetailsValue, init_Details, validate_Details, Details } from "./details";
import {
    compute_AutomationState,
    AutomationValue, init_Automation, update_Automation_os, validate_Automation,
    Automation
} from "./automation";

import './createVmDialog.css';

const _ = cockpit.gettext;

interface CreateVmModalValues {
    name: string,
    details: DetailsValue,
    automation: AutomationValue,
    osInfoList: OSInfo[],
    cpuSettings: CPUSettings | null,
    cpuConnection: ConnectionName | null,
}

function isUnattendedInstallation(values: CreateVmModalValues): boolean {
    function emptyUsers(users: AutomationValue["users"]) {
        return !users.rootPassword && !users.userLogin && !users.userPassword;
    }
    return values.details.source.type == DOWNLOAD_AN_OS && !emptyUsers(values.automation.users);
}

function downloadingDisabled(values: CreateVmModalValues): boolean {
    // This happens if a offlineToken is needed and we are either
    // still obtaining access token (validating offline token) or
    // failed to obtain one.

    const source = values.details.source;
    return (
        source.type == DOWNLOAD_AN_OS &&
            !!source.os &&
            needsRHToken(source.os.shortId) &&
            !isEmpty(source.offlineToken) &&
            isEmpty(source.accessToken)
    );
}

export const CreateVmModal = ({
    mode,
    initialSource,
    initialOS,
    initialName,
    initialSourceType,
    onClose,
} : {
    mode: 'create' | 'import';
    initialSource?: string | undefined;
    initialOS?: string | undefined;
    initialName?: string | undefined;
    initialSourceType?: string | undefined;
    onClose?: () => void;
}) => {
    const Dialogs = useDialogs();
    const [activeTabKey, setActiveTabKey] = useState<string | number>(0);
    const [cpuEditor, setCpuEditor] = useState<{ connectionName: ConnectionName, capabilities: DomainCapabilities } | null>(null);
    const [cpuLoading, setCpuLoading] = useState(false);
    const [cpuError, setCpuError] = useState<string | null>(null);

    async function init(): Promise<CreateVmModalValues> {
        async function poolGetAll(connectionName: ConnectionName) {
            try {
                if (connectionName == "system" || appState.loggedUser?.id != 0)
                    await storagePoolGetAll({ connectionName });
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            } catch (ex) {
                // Error has been logged by storagePoolGetAll and been
                // re-thrown.  We don't want any error here from
                // stopping the dialog from opening.
            }
        }

        const [osInfoList] = await Promise.all(
            [
                getOsInfoList(),
                poolGetAll("session"),
                poolGetAll("system"),
            ]
        );

        let defaultSourceType;
        if (mode == 'create') {
            // Use initialSourceType if provided, otherwise fall back to defaults
            if (initialSourceType) {
                defaultSourceType = initialSourceType;
            } else if (!appState.virtInstallCapabilities?.downloadOSSupported) {
                defaultSourceType = LOCAL_INSTALL_MEDIA_SOURCE;
            } else {
                defaultSourceType = DOWNLOAD_AN_OS;
            }
        } else {
            defaultSourceType = EXISTING_DISK_IMAGE_SOURCE;
        }

        return {
            name: initialName || "",
            details: init_Details(defaultSourceType, initialSource || "", initialOS || "", osInfoList),
            automation: init_Automation(),
            cpuSettings: null,
            cpuConnection: null,
            osInfoList
        };
    }

    function validate(dlg: DialogState<CreateVmModalValues>) {
        dlg.field("name").validate(name => {
            name = name.trim();
            if (isEmpty(name))
                name = dlg.values.details.suggestedName.trim();
            if (isEmpty(name))
                return _("Name must not be empty");
            else if (appState.vms.some(vm => vm.name === name && vm.connectionName == dlg.values.details.connectionName))
                return cockpit.format(_("VM $0 already exists"), name);
            else if (dlg.values.details.source.type === CLOUD_IMAGE && !dlg.values.automation.cloudHostname && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(name))
                return _("Set a valid hostname in Automation when the VM name is not a valid hostname");
        });

        validate_Details(dlg.field("details"));
        validate_Automation(dlg.field("automation"), dlg.values.details);
    }

    async function onCreateClicked(values: CreateVmModalValues, variant: "run" | "edit") {
        const { storagePools } = appState;
        const { details, automation } = values;
        const { source } = details;
        const vmName = isEmpty(values.name.trim()) ? values.details.suggestedName.trim() : values.name.trim();

        const users = automation.users;
        const unattendedInstallation = !(source.type === CLOUD_IMAGE) && !!(users.rootPassword || users.userLogin || users.userPassword);
        const vmParams = {
            connectionName: details.connectionName,
            vmName,
            source: source.source,
            sourceType: source.type,
            os: source.os ? source.os.shortId : 'auto',
            osVersion: source.os ? source.os.version : '',
            profile: automation.profile,
            memorySize: Math.ceil(convertToUnit(details.memory.size, details.memory.unit, units.MiB)),
            storageSize: convertToUnit(details.storage.newSize.size, details.storage.newSize.unit, units.GiB),
            storagePool: details.storage.storagePoolName,
            storageVolume: details.storage.storageVolume,
            unattended: unattendedInstallation,
            userPassword: users.userPassword,
            rootPassword: users.rootPassword,
            userLogin: users.userLogin,
            sshKeys: automation.sshKeys.map(key => key.text),
            sudoAccess: source.type === CLOUD_IMAGE && users.userLogin ? automation.sudoAccess : 'none',
            userGroups: automation.userGroups.trim() ? [...new Set(automation.userGroups.split(',').map(group => group.trim()))] : [],
            setupScript: source.type === CLOUD_IMAGE ? automation.setupScript : '',
            cpuSettings: values.cpuConnection === details.connectionName ? values.cpuSettings ?? undefined : undefined,
            cloudHostname: automation.cloudHostname,
            startVm: variant == "run",
            accessToken: source.accessToken,
            extraArguments: automation.extraArgs,
        };

        domainCreate(vmParams).then(() => {
            if (details.storage.storagePoolName === "NewVolumeQCOW2" || details.storage.storagePoolName === "NewVolumeRAW") {
                const storagePool = storagePools.find(pool => pool.connectionName === details.connectionName && pool.name === "default");
                if (storagePool)
                    storagePoolRefresh({ connectionName: storagePool.connectionName, objPath: storagePool.id });
            }
        }, (exception) => {
            console.error(`spawn 'vm creation' returned error: "${JSON.stringify(exception)}"`);
            appState.addNotification({
                text: cockpit.format(_("Creation of VM $0 failed"), vmParams.vmName),
                detail: exception.message.split(/Traceback(.+)/)[0],
            });
        });

        if (variant == "edit") {
            cockpit.location.go(["vm"], {
                ...cockpit.location.options,
                name: vmName,
                connection: details.connectionName
            });
        }
    }

    const dlg = useDialogState_async(init, validate);

    async function openCPUDialog() {
        if (!(dlg instanceof DialogState))
            return;
        setCpuLoading(true);
        setCpuError(null);
        const connectionName = dlg.values.details.connectionName;
        try {
            const capabilities = await domainGetCapabilities({ connectionName, arch: '', model: '' });
            setCpuEditor({ connectionName, capabilities });
        } catch (error) {
            setCpuError(String(error));
        } finally {
            setCpuLoading(false);
        }
    }

    let dialogBody;

    const handleTabClick = (event: React.MouseEvent, tabIndex: number | string) => {
        // Prevent the form from being submitted.
        event.preventDefault();
        setActiveTabKey(tabIndex);
    };

    if (dlg == null) {
        dialogBody = (
            <Flex justifyContent={{ default: 'justifyContentCenter' }} alignItems={{ default: 'alignItemsCenter' }} style={{ minHeight: '200px' }}>
                <FlexItem>
                    <Spinner size="lg" />
                </FlexItem>
                <FlexItem>
                    {_("Loading operating system information...")}
                </FlexItem>
            </Flex>
        );
    } else if (dlg instanceof DialogState) {
        const autoState = compute_AutomationState(dlg.values.details.source);

        dialogBody = (
            <Form isHorizontal>
                <DialogTextInput
                    label={_("Name")}
                    field={dlg.field("name")}
                    placeholder={
                        isEmpty(dlg.values.details.suggestedName.trim())
                            ? _("Unique name")
                            : cockpit.format(_("Unique name, default: $0"), dlg.values.details.suggestedName)
                    }
                />
                { mode === "create"
                    ? <Tabs activeKey={activeTabKey} onSelect={handleTabClick}>
                        <Tab
                              eventKey={0}
                              title={<TabTitleText>{_("Details")}</TabTitleText>}
                              id="details-tab"
                        >
                            <FormSection>
                                <Details
                                    field={
                                        dlg.field(
                                            "details",
                                            val => update_Automation_os(dlg.field("automation"), val.source.os)
                                        )
                                    }
                                    osInfoList={dlg.values.osInfoList}
                                />
                                <FormGroup label={_("CPUs")}>
                                    <Button id="create-vm-cpu" variant="link" isInline onClick={openCPUDialog} isLoading={cpuLoading} isDisabled={cpuLoading}>
                                        {dlg.values.cpuSettings && dlg.values.cpuConnection === dlg.values.details.connectionName
                                            ? cockpit.format(_("$0 vCPUs, $1"), dlg.values.cpuSettings.count, dlg.values.cpuSettings.model || dlg.values.cpuSettings.mode)
                                            : _("Configure CPUs")}
                                    </Button>
                                    {cpuError && <Alert isInline variant="danger" title={cpuError} />}
                                </FormGroup>
                            </FormSection>
                        </Tab>
                        <Tab
                              eventKey={1}
                              title={<TabTitleText>{_("Automation")}</TabTitleText>}
                              id="automation"
                              {...autoState.excuse && { tooltip: <Tooltip content={autoState.excuse} /> }}
                              isAriaDisabled={!!autoState.excuse}
                        >
                            <FormSection>
                                <Automation
                                      field={dlg.field("automation")}
                                      state={autoState}
                                />
                            </FormSection>
                        </Tab>
                    </Tabs>
                    : <Details
                          field={dlg.field("details")}
                          osInfoList={dlg.values.osInfoList}
                    />
                }
            </Form>
        );
    }

    const handleClose = onClose ?? Dialogs.close;

    if (cpuEditor && dlg instanceof DialogState) {
        const settings = dlg.values.cpuConnection === cpuEditor.connectionName && dlg.values.cpuSettings
            ? dlg.values.cpuSettings
            : { max: 1, count: 1, sockets: 1, cores: 1, threads: 1, mode: 'host-passthrough', model: undefined };
        return (
            <CPUDialog
                vm={{
                    name: dlg.values.name || dlg.values.details.suggestedName || _("New VM"),
                    state: 'shut off',
                    vcpus: { max: String(settings.max), count: String(settings.count), placement: 'static' },
                    cpu: {
                        mode: settings.mode,
                        model: settings.model,
                        topology: {
                            sockets: String(settings.sockets),
                            cores: String(settings.cores),
                            threads: String(settings.threads),
                        },
                    },
                }}
                maxVcpu={cpuEditor.capabilities.maxVcpu}
                models={cpuEditor.capabilities.cpuModels}
                onClose={() => setCpuEditor(null)}
                onSave={async settings => {
                    dlg.field("cpuSettings").set(settings);
                    dlg.field("cpuConnection").set(cpuEditor.connectionName);
                }}
            />
        );
    }

    const unattendedInstallation = dlg instanceof DialogState && isUnattendedInstallation(dlg.values);
    const downloadingIsDisabled = dlg instanceof DialogState && downloadingDisabled(dlg.values);

    const createAndEdit = (
        <DialogActionButton
            dialog={dlg}
            ouiaId="dialog-edit"
            variant="secondary"
            action={values => onCreateClicked(values, "edit")}
            excuse={
                unattendedInstallation
                    ? _("Setting the user passwords for unattended installation requires starting the VM when creating it")
                    : undefined
            }
            isDisabled={downloadingIsDisabled}
        >
            {mode == 'create' ? _("Create and edit") : _("Import and edit")}
        </DialogActionButton>
    );

    return (
        <Modal
            position="top"
            variant="medium"
            id='create-vm-dialog'
            isOpen
            onClose={handleClose}
        >
            <ModalHeader
                title={mode == 'create' ? _("Create new virtual machine") : _("Import a virtual machine")}
            />
            <ModalBody>
                <DialogErrorMessage dialog={dlg} />
                {dialogBody}
            </ModalBody>
            <ModalFooter>
                <DialogActionButton
                    dialog={dlg}
                    action={values => onCreateClicked(values, "run")}
                    onClose={handleClose}
                    isDisabled={downloadingIsDisabled}
                >
                    {mode == 'create' ? _("Create and run") : _("Import and run")}
                </DialogActionButton>
                {createAndEdit}
                <DialogCancelButton
                    dialog={dlg}
                    onClose={handleClose}
                >
                    {_("Cancel")}
                </DialogCancelButton>
            </ModalFooter>
        </Modal>
    );
};

interface CreateVmActionProps {
    mode: 'create' | 'import';
}

export const CreateVmAction = ({ mode }: CreateVmActionProps) => {
    const vi_caps = appState.virtInstallCapabilities;

    const open = () => {
        // Open dialog by setting URL parameter - dialog is rendered declaratively based on URL
        cockpit.location.replace(cockpit.location.path, { action: mode });
    };

    let testdata;
    if (!vi_caps)
        testdata = "disabledCheckingFeatures";
    else if (!vi_caps.virtInstallAvailable)
        testdata = "disabledVirtInstall";

    let createButton = (
        <Button isDisabled={testdata !== undefined}
                test-data={testdata}
                id={mode === 'create' ? 'create-new-vm' : 'import-existing-vm'}
                variant='secondary'
                onClick={open}>
            {mode === 'create' ? _("Create VM") : _("Import VM")}
        </Button>
    );

    if (!vi_caps?.virtInstallAvailable)
        createButton = (
            <Tooltip id='virt-install-not-available-tooltip'
                     content={_("virt-install package needs to be installed on the system in order to create new VMs")}>
                <span>
                    {createButton}
                </span>
            </Tooltip>
        );
    else
        createButton = (
            <Tooltip id={mode + '-button-tooltip'}
                     position={mode === "create" ? "top-end" : "top"}
                     className={mode === "create" ? "custom-arrow" : ""}
                     content={mode === "create"
                         ? _("Create VM from local or network installation medium")
                         : _("Create VM by importing a disk image of an existing VM installation")
                     }
                     isContentLeftAligned>
                <span>
                    {createButton}
                </span>
            </Tooltip>
        );

    return createButton;
};
