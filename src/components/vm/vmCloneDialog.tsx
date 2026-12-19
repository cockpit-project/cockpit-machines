/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2020 Red Hat, Inc.
 */

import cockpit from 'cockpit';
import React, { useState } from 'react';

import type { VM } from '../../types';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import {
    Modal, ModalBody, ModalFooter, ModalHeader
} from '@patternfly/react-core/dist/esm/components/Modal';
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { isEmpty, isObjectEmpty } from '../../helpers.js';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import "./vmCloneDialog.css";
const _ = cockpit.gettext;

interface Validation {
    name?: string;
}

interface DialogError {
    dialogError?: string;
}

export const CloneDialog = ({ vm }: { vm: VM }) => {
    const { name, connectionName } = vm;
    const hasDisks = Object.values(vm.disks).some(disk => disk.device === "disk" && !disk.readonly && !disk.shareable);
    const [sparse, setSparse] = useState(true);
    const Dialogs = useDialogs();
    const [newVmName, setNewVmName] = useState(name + '-clone');
    const [inProgress, setInProgress] = useState(false);
    const [virtCloneOutput, setVirtCloneOutput] = useState('');
    const [error, dialogErrorSet] = useState<DialogError>({});

    function validateParams() {
        const validation: Validation = {};
        if (isEmpty(newVmName.trim()))
            validation.name = _("Name must not be empty");

        return validation;
    }

    function onClone() {
        const validation = validateParams();
        if (inProgress || !isObjectEmpty(validation))
            return;

        dialogErrorSet({});
        setVirtCloneOutput('');
        setInProgress(true);
        return cockpit.spawn(
            [
                "virt-clone", "--connect", "qemu:///" + connectionName,
                "--original", name, "--name", newVmName,
                "--auto-clone",
                // virt-clone requests sparse allocation by default; there is no --sparse flag.
                ...(hasDisks && !sparse ? ["--nonsparse"] : [])
            ],
            {
                pty: true,
                ...(connectionName === "system" ? { superuser: "try" } : { })
            })
                .stream(setVirtCloneOutput)
                .then(Dialogs.close, () => {
                    setInProgress(false);
                    dialogErrorSet({ dialogError: cockpit.format(_("Failed to clone VM $0"), name) });
                });
    }

    const validationFailed = validateParams();
    return (
        <Modal position="top" variant="small" isOpen onClose={Dialogs.close}>
            <ModalHeader title={cockpit.format(_("Create a clone VM based on $0"), name)} />
            <ModalBody>
                <Form onSubmit={e => {
                    e.preventDefault();
                    onClone();
                }}
                isHorizontal>
                    {error.dialogError && <ModalError dialogError={error.dialogError} dialogErrorDetail={virtCloneOutput} />}
                    <FormGroup label={_("Name")} fieldId="vm-name"
                               id="vm-name-group">
                        <TextInput id='vm-name'
                                   isDisabled={inProgress}
                                   validated={validationFailed.name ? "error" : "default"}
                                   value={newVmName}
                                   onChange={(_, value) => setNewVmName(value)} />
                        <FormHelper helperTextInvalid={validationFailed.name} />
                    </FormGroup>
                    {hasDisks && (
                        <FormGroup label={_("Disk allocation")} fieldId="clone-sparse">
                            <Checkbox id="clone-sparse"
                                      label={_("Preserve sparse allocation when supported")}
                                      description={!sparse && _("Full allocation may require the entire virtual disk capacity.")}
                                      isChecked={sparse}
                                      isDisabled={inProgress}
                                      onChange={(_, checked) => setSparse(checked)} />
                        </FormGroup>
                    )}
                </Form>
            </ModalBody>
            <ModalFooter>
                {isObjectEmpty(error) && virtCloneOutput && <code className="vm-clone-virt-clone-output">{virtCloneOutput}</code>}
                <Button variant='primary'
                        isDisabled={inProgress || !isObjectEmpty(validationFailed)}
                        isLoading={inProgress}
                        onClick={onClone}>
                    {_("Clone")}
                </Button>
                <Button variant='link' onClick={Dialogs.close}>
                    {_("Cancel")}
                </Button>
            </ModalFooter>
        </Modal>
    );
};
