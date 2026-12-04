/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import cockpit from 'cockpit';
import React from 'react';

import type { OSInfo } from '../../types';

import { FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Grid, GridItem } from "@patternfly/react-core/dist/esm/layouts/Grid";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TrashIcon } from '@patternfly/react-icons';

import {
    URL_SOURCE,
    LOCAL_INSTALL_MEDIA_SOURCE,
    CLOUD_IMAGE,
    DOWNLOAD_AN_OS,
    getOSStringRepresentation,
} from "./createVmDialogUtils.js";
import { appState } from '../../state';

import {
    DialogField,
    DialogHelperText,
    DialogTextInput,
    DialogDropdownSelect,
} from 'cockpit/dialog';

import { DynamicList } from "./dynamicList";
import { PasswordInput } from "./passwordInput";
import { type DetailsValue } from "./details";

const _ = cockpit.gettext;

interface UsersConfigurationValue {
    rootPassword: string,
    userLogin: string,
    userPassword: string,
}

const UsersConfigurationRow = ({
    field,
    rootPasswordLabelInfo,
    forUnattended = false,
} : {
    field: DialogField<UsersConfigurationValue>,
    rootPasswordLabelInfo: string,
    forUnattended?: boolean,
}) => {
    return (
        <>
            <PasswordInput
                label={_("Root password")}
                labelInfo={rootPasswordLabelInfo}
                field={field.sub("rootPassword")}
            />
            {(!forUnattended || appState.virtInstallCapabilities?.unattendedUserLogin) &&
                <>
                    <DialogTextInput
                        label={_("User login")}
                        field={field.sub("userLogin")}
                    />
                    <PasswordInput
                        label={_("User password")}
                        labelInfo={forUnattended ? _("Leave the password blank if you do not wish to have a user account created") : _("Set a console password, or leave blank to use an SSH key only")}
                        field={field.sub("userPassword")}
                    />
                </>}
        </>
    );
};

interface SshKey {
    type: string;
    data: string;
    comment: string;
}

interface SshKeyValue {
    text: string;
    parsedKey: SshKey | null;
}

async function parseKey(key: string): Promise<SshKey | null> {
    const parts = key.split(" ");
    if (parts.length >= 2) {
        try {
            await cockpit.spawn(["ssh-keygen", "-l", "-f", "-"], { err: "message" }).input(key);
            return {
                type: parts[0],
                data: parts[1],
                comment: parts.slice(2).join(" "), // comment is optional in SSH-format
            };
        } catch (ex) {
            console.debug("failed to parse key", String(ex));
        }
    }
    return null;
}

const SshKeysRow = ({
    field,
    removeItem,
    addItem,
} : {
    field: DialogField<SshKeyValue>,
    removeItem: () => void,
    addItem: (v: SshKeyValue) => void,
}) => {
    const { text, parsedKey } = field.get();

    const textChanged = () => {
        field.get_async(async (value, signal) => {
            const lines = value.text.split(/\r?\n/);
            const keys = [];
            for (const l of lines) {
                keys.push(await parseKey(l));
            }
            if (!signal.aborted) {
                // First is for us
                field.sub("text").set(lines[0]);
                field.sub("parsedKey").set(keys[0]);
                // Rest will be added as new items
                for (let i = 1; i < lines.length; i++) {
                    if (lines[i].trim())
                        addItem({ text: lines[i], parsedKey: keys[i] });
                }
            }
        });
    };

    return (
        <Grid data-ouia-component-id={field.ouia_id()}>
            <GridItem span={11}>
                {parsedKey
                    ? (
                        <FlexItem
                            id="validated"
                        >
                            <strong>{parsedKey.comment}</strong>
                            <span>{parsedKey.comment ? " - " + parsedKey.type : parsedKey.type}</span>
                            <div>{parsedKey.data}</div>
                        </FlexItem>
                    )
                    : (
                        <FormGroup
                            label={_("Public key")}
                        >
                            <TextArea
                                value={text}
                                aria-label={_("Public SSH key")}
                                onChange={(_, value) => field.sub("text", textChanged).set_debounced(value)}
                                rows={3}
                            />
                            <DialogHelperText
                                field={field}
                                explanation={_("Keys are located in ~/.ssh/ and have a \".pub\" extension.")}
                            />
                        </FormGroup>
                    )
                }
            </GridItem>
            <GridItem
                span={1}
                className="pf-m-1-col-on-md remove-button-group"
            >
                <Button
                    variant='plain'
                    className="btn-close"
                    ouiaId={field.ouia_id("remove")}
                    size="sm"
                    aria-label={_("Remove item")}
                    icon={<TrashIcon />}
                    onClick={() => removeItem()}
                />
            </GridItem>
        </Grid>
    );
};

export interface AutomationValue {
    os: OSInfo | null;
    profiles: string[];
    profile: string;
    users: UsersConfigurationValue,
    sshKeys: SshKeyValue[];
    extraArgs: string;
    sudoAccess: 'passwordless' | 'password' | 'none';
    userGroups: string;
    setupScript: string;
    cloudHostname: string;
}

const UnattendedRow = ({
    field,
} : {
    field: DialogField<AutomationValue>,
}) => {
    function makeProfileOption(profile: string) {
        let profileName;
        if (profile == 'jeos')
            profileName = 'Server';
        else if (profile == 'desktop')
            profileName = 'Workstation';
        else
            profileName = profile;
        return {
            value: profile,
            label: profileName,
        };
    }

    const { profiles } = field.get();

    return (
        <>
            {profiles.length > 0 &&
                <DialogDropdownSelect
                    label={_("Profile")}
                    field={field.sub("profile")}
                    options={profiles.map(makeProfileOption)}
                />
            }
            <UsersConfigurationRow
                forUnattended
                field={field.sub("users")}
                rootPasswordLabelInfo={_("Leave the password blank if you do not wish to have a root account created")}
            />
        </>
    );
};

function validate_CloudInit(field: DialogField<AutomationValue>) {
    field.validate(val => {
        let userPassword;
        let userLogin;
        if (val.users.userLogin && !val.users.userPassword && val.sshKeys.length === 0)
            userPassword = _("User password must not be empty when user login is set");
        if (val.users.userPassword && !val.users.userLogin)
            userLogin = _("User login must not be empty when user password is set");
        else if (val.sshKeys.length > 0 && !val.users.userLogin)
            userLogin = _("User login must not be empty when SSH keys are set");
        else if (val.users.userLogin && (val.users.userLogin === "root" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(val.users.userLogin)))
            userLogin = _("Enter a non-root Linux username using lowercase letters, digits, underscores or hyphens");
        return {
            sudoAccess: val.sudoAccess === 'password' && !val.users.userPassword
                ? _("Set a user password or select another sudo access option")
                : undefined,
            userGroups: val.userGroups.trim() && (!val.users.userLogin || val.userGroups.split(',').some(group => !/^[a-z_][a-z0-9_-]{0,31}$/.test(group.trim())))
                ? _("Enter a user login and comma-separated Linux group names")
                : undefined,
            cloudHostname: val.cloudHostname && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(val.cloudHostname)
                ? _("Enter a hostname of up to 63 letters, digits or hyphens, starting and ending with a letter or digit")
                : undefined,
            users: {
                userPassword,
                userLogin,
            }
        };
    });
}

const CloudInitOptionsRow = ({
    field,
} : {
    field: DialogField<AutomationValue>,
}) => {
    const sub_sshKeys = field.sub("sshKeys");

    return (
        <>
            <UsersConfigurationRow
                field={field.sub("users")}
                rootPasswordLabelInfo={_("Leave the password blank if you do not wish to set a root password")}
            />
            <FormGroup label={_("Sudo access")} fieldId="cloud-sudo-access">
                <FormSelect
                    id="cloud-sudo-access"
                    value={field.get().sudoAccess}
                    onChange={(_, value) => field.sub("sudoAccess").set(value as AutomationValue["sudoAccess"])}
                >
                    <FormSelectOption value="passwordless" label={_("Sudo without password")} />
                    <FormSelectOption value="none" label={_("No sudo access")} />
                    <FormSelectOption value="password" label={_("Sudo with password")} isDisabled={!field.get().users.userPassword} />
                </FormSelect>
                <DialogHelperText field={field.sub("sudoAccess")} />
            </FormGroup>
            <DialogTextInput
                label={_("Groups")}
                field={field.sub("userGroups")}
                explanation={_("Comma-separated groups to add the user to. Missing groups will be created.")}
            />
            <DialogTextInput
                label={_("Hostname")}
                field={field.sub("cloudHostname")}
                explanation={_("Leave blank to use the VM name")}
            />
            <FormGroup label={_("Setup script")} fieldId="cloud-setup-script">
                <TextArea
                    id="cloud-setup-script"
                    value={field.get().setupScript}
                    onChange={(_, value) => field.sub("setupScript").set(value)}
                    rows={8}
                    spellCheck={false}
                />
                <DialogHelperText field={field.sub("setupScript")} explanation={_("Runs as root once during first-boot setup, after user creation. Use Bash syntax.")} />
            </FormGroup>
            <DynamicList<SshKeyValue>
                emptyStateString={_("No SSH keys specified")}
                label={_("SSH keys")}
                actionLabel={_("Add SSH keys")}
                field={sub_sshKeys}
                init={{ text: "", parsedKey: null }}
                render={
                    (f, i) => <SshKeysRow
                                  key={i}
                                  field={f}
                                  removeItem={() => sub_sshKeys.remove(i)}
                                  addItem={val => sub_sshKeys.add(val)}
                    />
                }
            />
        </>
    );
};

const ExtraArgumentsRow = ({
    field,
    os,
} : {
    field: DialogField<string>,
    os: OSInfo,
}) => {
    return (
        <DialogTextInput
            label={_("Boot arguments")}
            field={field}
            explanation={cockpit.format(_("Arguments passed to the booted kernel can often be used to control the installer. Refer to the documentation of the installer of $0."), os.name)}
        />
    );
};

export interface AutomationState {
    excuse: undefined | string,
    unattendedInstructionsMessage: string,
    showUnattendedRow: boolean,
    showCloudInitRow: boolean,
    showExtraArgsRow: boolean,
}

export function compute_AutomationState(source: DetailsValue["source"]): AutomationState {
    const unattendedInstructionsMessage = _("Enter root and/or user information to enable unattended installation.");
    const unattendedUnavailableMessage = _("Automated installs are only available when downloading an image, an install tree or using cloud-init.");
    const unattendedOsUnsupportedMessageFormat = (os: string) => cockpit.format(_("$0 does not support unattended installation."), os);

    let showUnattendedRow = false;
    let showCloudInitRow = false;
    let showExtraArgsRow = false;
    if ((source.type == URL_SOURCE || source.type == LOCAL_INSTALL_MEDIA_SOURCE) && source.os) {
        if (source.source && !source.source.endsWith(".iso"))
            showExtraArgsRow = source.os.treeInstallable;
    } else if (source.type == DOWNLOAD_AN_OS) {
        showUnattendedRow = !!source.os?.unattendedInstallable;
        showExtraArgsRow = !!source.os?.treeInstallable;
    } else if (source.type === CLOUD_IMAGE && appState.virtInstallCapabilities?.cloudInitSupported) {
        showCloudInitRow = true;
    }

    let excuse;
    if (!showUnattendedRow && !showCloudInitRow && !showExtraArgsRow) {
        excuse = unattendedUnavailableMessage;
    } else if (source.os && source.type === DOWNLOAD_AN_OS && appState.virtInstallCapabilities?.unattendedSupported) {
        if (!showUnattendedRow && !showExtraArgsRow) {
            excuse = unattendedOsUnsupportedMessageFormat(getOSStringRepresentation(source.os));
        }
    }

    return {
        excuse,
        unattendedInstructionsMessage,
        showUnattendedRow,
        showCloudInitRow,
        showExtraArgsRow,
    };
}

export function init_Automation(): AutomationValue {
    return {
        os: null,
        profiles: [],
        profile: "",
        users: {
            rootPassword: "",
            userLogin: "",
            userPassword: "",
        },
        sshKeys: [],
        extraArgs: "",
        sudoAccess: 'passwordless',
        userGroups: '',
        setupScript: '',
        cloudHostname: "",
    };
}

export function update_Automation_os(field: DialogField<AutomationValue>, os: OSInfo | null) {
    const profiles = os ? [...os.profiles].sort().reverse() : [];
    let { profile } = field.get();

    if (!profiles.includes(profile)) {
        profile = profiles.length > 0 ? profiles[0] : "";
    }

    field.sub("os").set(os);
    field.sub("profiles").set(profiles);
    field.sub("profile").set(profile);
}

export function validate_Automation(field: DialogField<AutomationValue>, details: DetailsValue) {
    if (details.source.type === CLOUD_IMAGE && appState.virtInstallCapabilities?.cloudInitSupported) {
        validate_CloudInit(field);
    }
}

export const Automation = ({
    field,
    state,
} : {
    field: DialogField<AutomationValue>,
    state: AutomationState,
}) => {
    const { os } = field.get();

    return (
        <>
            {(state.showUnattendedRow || state.showCloudInitRow) && state.unattendedInstructionsMessage}
            {state.showUnattendedRow &&
                <UnattendedRow
                    field={field}
                />
            }
            {state.showCloudInitRow &&
                <CloudInitOptionsRow
                    field={field}
                />
            }
            {state.showExtraArgsRow && os &&
                <ExtraArgumentsRow
                    field={field.sub("extraArgs")}
                    os={os}
                />
            }
        </>
    );
};
