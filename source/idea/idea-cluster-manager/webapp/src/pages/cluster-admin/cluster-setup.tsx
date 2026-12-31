/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import React, {useCallback, useEffect, useRef, useState} from "react";
import {Alert, Button, Container, CopyToClipboard, FormField, Header, Input, SpaceBetween, StatusIndicator} from "../../ui";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import type {IdeaAppNavigationProps} from "../../navigation/navigation-utils";
import {AppContext} from "../../common";
import {Constants} from "../../common/constants";
import {USERNAME_PATTERN, USERNAME_RULE} from "../../common/form-patterns";
import {User} from "../../client/data-model";
import "./cluster-setup.css";

/** Props passed to ClusterSetup by App.tsx. */
export type ClusterSetupProps = Omit<IdeaAppLayoutProps & IdeaSideNavigationProps, keyof IdeaAppNavigationProps>;

interface SetupSettings {
    clusterName: string;
    awsRegion: string;
    administratorUsername: string;
    redirectUrl: string;
    ssoEnabled: boolean;
    ssoProviderName: string;
}

const DEFAULT_ADMIN_USERNAME = "clusteradmin";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_USER_PAGES = 50;

/** Safely narrows an unknown value to a plain object record. */
function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

/** Reads a trimmed non-empty string value from an unknown field. */
function asString(value: unknown, fallback = ""): string {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
            return trimmed;
        }
    }
    return fallback;
}

/** Extracts a readable error message from an unknown rejection value. */
function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message;
    }
    const record = asRecord(error);
    if (typeof record.message === "string" && record.message.trim().length > 0) {
        return record.message;
    }
    return fallback;
}

/**
 * Computes the portal OIDC redirect URL matching ideactl's portalCallbackUrl
 * and web_portal.py's sso_initiate_route.
 */
export function buildPortalRedirectUrl(
    clusterSettings: Record<string, unknown>,
    clusterManagerSettings: Record<string, unknown>,
    origin: string
): string {
    const loadBalancers = asRecord(clusterSettings.load_balancers);
    const externalAlb = asRecord(loadBalancers.external_alb);
    const certificates = asRecord(externalAlb.certificates);
    const host =
        asString(certificates.custom_dns_name) ||
        asString(externalAlb.custom_dns_name) ||
        asString(externalAlb.load_balancer_dns_name);
    const contextPath = asString(clusterManagerSettings.web_resources_context_path, "/").replace(/\/+$/, "");
    const base = host.length > 0 ? `https://${host}` : origin.replace(/\/+$/, "");
    return `${base}${contextPath}/sso/oauth2/callback`;
}

/**
 * Builds the exact ./idea-admin.sh sso configure command for OIDC setup.
 * Never embeds the client secret as text to paste over: reads it from OIDC_CLIENT_SECRET.
 */
export function buildSsoConfigureCommand(clusterName: string, awsRegion: string): string {
    return [
        "./idea-admin.sh sso configure \\",
        `  --cluster-name ${clusterName} \\`,
        `  --aws-region ${awsRegion} \\`,
        "  --provider-name <provider-name> \\",
        "  --provider-type OIDC \\",
        "  --provider-email-attribute email \\",
        "  --oidc-authorize-scopes \"openid email\" \\",
        "  --oidc-issuer <issuer-url> \\",
        "  --oidc-client-id <client-id> \\",
        "  --oidc-client-secret \"$OIDC_CLIENT_SECRET\""
    ].join("\n");
}

/**
 * Returns enabled administrator accounts other than the local cluster administrator
 * that have an email address, matching ideactl's and idea_auth's SSO precondition.
 */
export function findEligibleAdmins(users: ReadonlyArray<User>, administratorUsername: string): User[] {
    const localAdmin = administratorUsername.trim().toLowerCase();
    return users.filter((user) => {
        const username = (user.username ?? "").trim().toLowerCase();
        const email = (user.email ?? "").trim();
        return user.enabled === true && user.sudo === true && username.length > 0 && username !== localAdmin && email.length > 0;
    });
}

/** Reads every page of Accounts.ListUsers using existing pagination cursors. */
async function listAllUsers(context: AppContext): Promise<User[]> {
    const users: User[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_USER_PAGES; page++) {
        const result = await context.client().accounts().listUsers(
            cursor ? {paginator: {cursor}} : {}
        );
        if (Array.isArray(result.listing)) {
            users.push(...result.listing);
        }
        const nextCursor = result.paginator?.cursor;
        if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor) {
            break;
        }
        cursor = nextCursor;
    }
    return users;
}

/** Safely resolves a module id from ClusterSettingsService without throwing if global settings are absent. */
function resolveModuleId(context: AppContext, moduleName: string): string {
    try {
        return context.getClusterSettingsService().getModuleId(moduleName) ?? moduleName;
    } catch {
        return moduleName;
    }
}

/**
 * Three-step checklist for finishing a newly installed cluster:
 * 1. Create an administrator account with an email address.
 * 2. Configure OIDC single sign-on from the admin workstation.
 * 3. Sign in with single sign-on as that account.
 */
export function ClusterSetup(props: ClusterSetupProps): React.JSX.Element {
    const context = AppContext.get();
    const mounted = useRef(true);

    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [settings, setSettings] = useState<SetupSettings | null>(null);
    const [eligibleAdmins, setEligibleAdmins] = useState<User[]>([]);

    const [username, setUsername] = useState("");
    const [email, setEmail] = useState("");
    const [usernameError, setUsernameError] = useState<string | undefined>(undefined);
    const [emailError, setEmailError] = useState<string | undefined>(undefined);
    const [createError, setCreateError] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        const settingsClient = context.client().clusterSettings();
        const idpId = resolveModuleId(context, Constants.MODULE_IDENTITY_PROVIDER);
        const clusterId = resolveModuleId(context, Constants.MODULE_CLUSTER);
        const cmId = resolveModuleId(context, Constants.MODULE_CLUSTER_MANAGER);

        const [idpResult, clusterResult, cmResult, usersResult] = await Promise.allSettled([
            settingsClient.getModuleSettings({module_id: idpId}),
            settingsClient.getModuleSettings({module_id: clusterId}),
            settingsClient.getModuleSettings({module_id: cmId}),
            listAllUsers(context)
        ]);

        if (!mounted.current) {
            return;
        }

        if (idpResult.status === "rejected" || usersResult.status === "rejected") {
            setLoadError("Could not load setup status. Try again.");
            setLoading(false);
            return;
        }

        const idpSettings = asRecord(idpResult.value.settings);
        const cognitoSettings = asRecord(idpSettings.cognito);
        const clusterSettings = clusterResult.status === "fulfilled" ? asRecord(clusterResult.value.settings) : {};
        const cmSettings = cmResult.status === "fulfilled" ? asRecord(cmResult.value.settings) : {};
        const awsSettings = asRecord(clusterSettings.aws);
        const appData = asRecord(window.idea?.app);

        const clusterName =
            asString(clusterSettings.cluster_name) ||
            asString(appData.cluster_name) ||
            asString(context.auth().getClusterName(), "<cluster-name>");
        const awsRegion =
            asString(awsSettings.region) ||
            asString(appData.aws_region) ||
            asString(context.auth().getAwsRegion(), "<aws-region>");
        const administratorUsername = asString(clusterSettings.administrator_username, DEFAULT_ADMIN_USERNAME);
        const ssoEnabled = cognitoSettings.sso_enabled === true;
        const ssoProviderName = asString(cognitoSettings.sso_idp_provider_name);
        const redirectUrl = buildPortalRedirectUrl(clusterSettings, cmSettings, window.location.origin);

        setSettings({
            clusterName,
            awsRegion,
            administratorUsername,
            redirectUrl,
            ssoEnabled,
            ssoProviderName
        });
        setEligibleAdmins(findEligibleAdmins(usersResult.value, administratorUsername));
        setLoading(false);
    }, [context]);

    useEffect(() => {
        mounted.current = true;
        void load();
        return () => {
            mounted.current = false;
        };
    }, [load]);

    const handleCreateAdmin = async () => {
        if (creating) {
            return;
        }
        const cleanUsername = username.trim().toLowerCase();
        const cleanEmail = email.trim();
        const localAdmin = (settings?.administratorUsername ?? DEFAULT_ADMIN_USERNAME).trim().toLowerCase();

        let valid = true;
        const usernameRegex = new RegExp(USERNAME_PATTERN);
        if (cleanUsername.length === 0) {
            setUsernameError("Enter a username.");
            valid = false;
        } else if (!usernameRegex.test(cleanUsername)) {
            setUsernameError(USERNAME_RULE);
            valid = false;
        } else if (cleanUsername === localAdmin) {
            setUsernameError("Use a different username from the local cluster administrator.");
            valid = false;
        } else {
            setUsernameError(undefined);
        }

        if (cleanEmail.length === 0) {
            setEmailError("Enter an email address.");
            valid = false;
        } else if (!EMAIL_PATTERN.test(cleanEmail)) {
            setEmailError("Enter a valid email address.");
            valid = false;
        } else {
            setEmailError(undefined);
        }

        if (!valid) {
            return;
        }

        setCreating(true);
        setCreateError(null);
        try {
            const created = await context.client().accounts().createUser({
                user: {
                    username: cleanUsername,
                    email: cleanEmail,
                    sudo: true,
                    login_shell: "/bin/bash"
                },
                email_verified: false
            });
            if (!mounted.current) {
                return;
            }
            const createdUser: User = created.user ?? {
                username: cleanUsername,
                email: cleanEmail,
                sudo: true,
                enabled: true
            };
            setUsername("");
            setEmail("");
            setEligibleAdmins((current) => {
                const combined = [...current, {...createdUser, sudo: true, enabled: true}];
                return findEligibleAdmins(combined, localAdmin);
            });
            // Re-read the account list in the background so server state and display match.
            void listAllUsers(context)
                .then((allUsers) => {
                    if (mounted.current) {
                        setEligibleAdmins(findEligibleAdmins(allUsers, localAdmin));
                    }
                })
                .catch(() => undefined);
        } catch (error: unknown) {
            if (mounted.current) {
                setCreateError(errorMessage(error, "Could not create the administrator account."));
            }
        } finally {
            if (mounted.current) {
                setCreating(false);
            }
        }
    };

    const onFormKeyDown = (event: {detail: {key: string}}) => {
        if (event.detail.key === "Enter") {
            void handleCreateAdmin();
        }
    };

    const step1Done = eligibleAdmins.length > 0;
    const step2Done = settings?.ssoEnabled === true;
    const currentUsername = context.auth().getUsername().trim();
    const localAdmin = (settings?.administratorUsername ?? DEFAULT_ADMIN_USERNAME).trim().toLowerCase();
    const signedInAsLocalAdmin = currentUsername.toLowerCase() === localAdmin;
    const step3Done = step2Done && !signedInAsLocalAdmin;
    const primaryAdminName = eligibleAdmins[0]?.username;
    const targetAccountLabel = primaryAdminName ? primaryAdminName : "your administrator account";
    const ssoCommand = settings ? buildSsoConfigureCommand(settings.clusterName, settings.awsRegion) : "";

    const header = (
        <Header
            variant="h1"
            actions={<Button loading={loading} onClick={() => void load()}>Refresh</Button>}
        >
            Finish setup
        </Header>
    );

    const content = (
        <div className="cluster-setup">
            {loadError && (
                <Alert type="error" action={<Button onClick={() => void load()}>Retry</Button>}>
                    {loadError}
                </Alert>
            )}

            {step3Done && (
                <Alert
                    type="success"
                    header="Setup is finished"
                    action={<Button href="#/home">Go to home</Button>}
                >
                    Single sign-on is on and password sign-in is off.
                </Alert>
            )}

            {loading && settings === null && !loadError && (
                <Container header={<Header variant="h2">Checking setup status</Header>}>
                    <div className="cluster-setup__skeleton" aria-busy="true">
                        <div className="ui-skeleton cluster-setup__skeleton-bar"/>
                        <div className="ui-skeleton cluster-setup__skeleton-bar"/>
                    </div>
                </Container>
            )}

            {settings !== null && (
                <>
                    <Container
                        header={
                            <Header
                                variant="h2"
                                info={
                                    <StatusIndicator type={step1Done ? "success" : "pending"}>
                                        {step1Done ? "Done" : "To do"}
                                    </StatusIndicator>
                                }
                            >
                                1. Create your administrator account
                            </Header>
                        }
                    >
                        {step1Done ? (
                            <ul className="cluster-setup__accounts">
                                {eligibleAdmins.map((admin) => (
                                    <li key={admin.username} className="cluster-setup__account">
                                        <span className="mono">{admin.username}</span>
                                        <span className="cluster-setup__account-email">{admin.email}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <div className="cluster-setup__form">
                                <p className="cluster-setup__text">
                                    Create an administrator account with your email address before turning on single sign-on.
                                </p>
                                {createError && <Alert type="error">{createError}</Alert>}
                                <FormField label="Username" errorText={usernameError}>
                                    <Input
                                        value={username}
                                        disabled={creating}
                                        placeholder="alex"
                                        onKeyDown={onFormKeyDown}
                                        onChange={(event) => {
                                            setUsername(event.detail.value);
                                            if (usernameError) {
                                                setUsernameError(undefined);
                                            }
                                        }}
                                    />
                                </FormField>
                                <FormField label="Email" errorText={emailError}>
                                    <Input
                                        type="email"
                                        value={email}
                                        disabled={creating}
                                        placeholder="alex@example.org"
                                        onKeyDown={onFormKeyDown}
                                        onChange={(event) => {
                                            setEmail(event.detail.value);
                                            if (emailError) {
                                                setEmailError(undefined);
                                            }
                                        }}
                                    />
                                </FormField>
                                <div className="cluster-setup__form-actions">
                                    <Button
                                        variant="primary"
                                        loading={creating}
                                        loadingText="Creating administrator"
                                        onClick={() => void handleCreateAdmin()}
                                    >
                                        Create administrator
                                    </Button>
                                </div>
                            </div>
                        )}
                    </Container>

                    <Container
                        header={
                            <Header
                                variant="h2"
                                info={
                                    <StatusIndicator type={step2Done ? "success" : "pending"}>
                                        {step2Done ? "Done" : "To do"}
                                    </StatusIndicator>
                                }
                            >
                                2. Configure your identity provider
                            </Header>
                        }
                    >
                        {step2Done ? (
                            <p className="cluster-setup__text">
                                {settings.ssoProviderName
                                    ? `Single sign-on is on with ${settings.ssoProviderName}.`
                                    : "Single sign-on is on."}
                            </p>
                        ) : (
                            <SpaceBetween size="m">
                                <div className="cluster-setup__section">
                                    <p className="cluster-setup__label">Redirect URL</p>
                                    <p className="cluster-setup__text">
                                        Register this redirect URL in your identity provider OIDC application.
                                    </p>
                                    <div className="cluster-setup__code-row">
                                        <code className="cluster-setup__code mono">{settings.redirectUrl}</code>
                                        <CopyToClipboard
                                            textToCopy={settings.redirectUrl}
                                            copyButtonText="Copy"
                                            copyButtonAriaLabel="Copy redirect URL"
                                            copySuccessText="Copied"
                                            copyErrorText="Copy failed"
                                        />
                                    </div>
                                </div>

                                <div className="cluster-setup__section">
                                    <p className="cluster-setup__label">Values to bring back</p>
                                    <ul className="cluster-setup__list">
                                        <li>Issuer URL</li>
                                        <li>Client ID</li>
                                        <li>
                                            Client secret{" "}
                                            <span className="cluster-setup__list-note">(keep this in your shell)</span>
                                        </li>
                                    </ul>
                                </div>

                                <div className="cluster-setup__section">
                                    <p className="cluster-setup__label">Run from your admin workstation</p>
                                    <p className="cluster-setup__text">
                                        Set <span className="mono">OIDC_CLIENT_SECRET</span> in your shell, fill in the bracketed values, and run:
                                    </p>
                                    <div className="cluster-setup__cmd-wrap">
                                        <pre className="cluster-setup__cmd mono">{ssoCommand}</pre>
                                        <CopyToClipboard
                                            textToCopy={ssoCommand}
                                            copyButtonText="Copy"
                                            copyButtonAriaLabel="Copy sso configure command"
                                            copySuccessText="Copied"
                                            copyErrorText="Copy failed"
                                        />
                                    </div>
                                </div>
                            </SpaceBetween>
                        )}
                    </Container>

                    <Container
                        header={
                            <Header
                                variant="h2"
                                info={
                                    <StatusIndicator type={step3Done ? "success" : "pending"}>
                                        {step3Done ? "Done" : "To do"}
                                    </StatusIndicator>
                                }
                            >
                                3. Sign in with single sign-on
                            </Header>
                        }
                    >
                        {step3Done ? (
                            <p className="cluster-setup__text">
                                {currentUsername.length > 0
                                    ? <>Signed in as <span className="mono">{currentUsername}</span> with single sign-on. Password sign-in is off.</>
                                    : "Single sign-on is on and password sign-in is off."}
                            </p>
                        ) : step2Done ? (
                            <SpaceBetween size="s">
                                <p className="cluster-setup__text">
                                    Sign out of <span className="mono">{currentUsername}</span> and sign in with single sign-on as{" "}
                                    {primaryAdminName ? <span className="mono">{primaryAdminName}</span> : targetAccountLabel}.
                                </p>
                                <div>
                                    <Button variant="primary" onClick={() => void context.auth().logout()}>
                                        Sign out
                                    </Button>
                                </div>
                            </SpaceBetween>
                        ) : (
                            <p className="cluster-setup__text">
                                After step 2 finishes, sign out and sign in with single sign-on as{" "}
                                {primaryAdminName ? <span className="mono">{primaryAdminName}</span> : targetAccountLabel}.
                            </p>
                        )}
                    </Container>
                </>
            )}
        </div>
    );

    return (
        <IdeaAppLayout
            ideaPageId={props.ideaPageId}
            onPageChange={props.onPageChange}
            sideNavHeader={props.sideNavHeader}
            sideNavItems={props.sideNavItems}
            onSideNavChange={props.onSideNavChange}
            onFlashbarChange={props.onFlashbarChange}
            flashbarItems={props.flashbarItems}
            breadcrumbItems={[
                {text: "Home", href: "#/home"},
                {text: "Finish setup", href: ""}
            ]}
            header={header}
            contentType="default"
            content={content}
        />
    );
}

export default ClusterSetup;
