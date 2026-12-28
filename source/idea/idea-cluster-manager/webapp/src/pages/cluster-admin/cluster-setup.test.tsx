import {cleanup, render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {MemoryRouter} from "react-router-dom";
import {afterEach, describe, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import ClusterSetup, {buildPortalRedirectUrl, buildSsoConfigureCommand, findEligibleAdmins} from "./cluster-setup";
import type {User} from "../../client/data-model";

const PAGE_PROPS = {
    ideaPageId: "cluster-setup",
    onPageChange: () => {},
    sideNavHeader: {text: "IDEA", href: "#/"},
    sideNavItems: [],
    onSideNavChange: () => {},
    onFlashbarChange: () => {},
    flashbarItems: []
};

interface SetupFixtureOptions {
    ssoEnabled?: boolean;
    ssoProviderName?: string;
    users?: User[];
    currentUsername?: string;
    customDns?: string;
    lbDns?: string;
    contextPath?: string;
}

function renderSetup(options: SetupFixtureOptions = {}) {
    const context = initTestAppContext();
    window.idea.app.forgot_password_enabled = false;
    window.idea.app.sso = options.ssoEnabled === true;

    const settingsService = context.getClusterSettingsService();
    settingsService.globalSettings = {
        module_sets: {
            default: {
                "identity-provider": {module_id: "identity-provider"},
                cluster: {module_id: "cluster"},
                "cluster-manager": {module_id: "cluster-manager"}
            }
        }
    };
    vi.spyOn(settingsService, "fetchMaintenance").mockResolvedValue({enabled: false, message: "", ends_at: ""});
    vi.spyOn(context.auth(), "isModuleAdmin").mockReturnValue(true);
    vi.spyOn(context.auth(), "hasModuleAccess").mockReturnValue(true);
    vi.spyOn(context.auth(), "getUsername").mockReturnValue(options.currentUsername ?? "clusteradmin");

    const settingsClient = context.client().clusterSettings();
    vi.spyOn(settingsClient, "getModuleSettings").mockImplementation(async (request) => {
        if (request.module_id === "identity-provider") {
            return {
                settings: {
                    token_issuer: "idea",
                    cognito: {
                        sso_enabled: options.ssoEnabled === true,
                        sso_idp_provider_name: options.ssoProviderName ?? ""
                    }
                }
            };
        }
        if (request.module_id === "cluster") {
            return {
                settings: {
                    cluster_name: "sample-cluster",
                    administrator_username: "clusteradmin",
                    aws: {region: "us-west-2"},
                    load_balancers: {
                        external_alb: {
                            load_balancer_dns_name: options.lbDns ?? "alb.sample.example.invalid",
                            certificates: {custom_dns_name: options.customDns ?? "portal.example.invalid"}
                        }
                    }
                }
            };
        }
        return {
            settings: {
                web_resources_context_path: options.contextPath ?? "/"
            }
        };
    });

    const accounts = context.client().accounts();
    const listUsers = vi.spyOn(accounts, "listUsers").mockResolvedValue({
        listing: options.users ?? [{username: "clusteradmin", email: "", sudo: true, enabled: true}],
        paginator: {}
    });

    const view = render(
        <MemoryRouter>
            <ClusterSetup {...PAGE_PROPS}/>
        </MemoryRouter>
    );
    return {context, accounts, listUsers, ...view};
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("ClusterSetup helpers", () => {
    it("computes the portal callback URL from custom DNS, ALB DNS, and context path", () => {
        expect(
            buildPortalRedirectUrl(
                {load_balancers: {external_alb: {certificates: {custom_dns_name: "portal.example.invalid"}}}},
                {web_resources_context_path: "/"},
                "http://localhost:3000"
            )
        ).toBe("https://portal.example.invalid/sso/oauth2/callback");

        expect(
            buildPortalRedirectUrl(
                {load_balancers: {external_alb: {load_balancer_dns_name: "alb.example.invalid"}}},
                {web_resources_context_path: "/portal/"},
                "http://localhost:3000"
            )
        ).toBe("https://alb.example.invalid/portal/sso/oauth2/callback");
    });

    it("builds the sso configure command with cluster name, Region, and env-var client secret", () => {
        const command = buildSsoConfigureCommand("sample-cluster", "us-west-2");
        expect(command).toContain("./idea-admin.sh sso configure");
        expect(command).toContain("--cluster-name sample-cluster");
        expect(command).toContain("--aws-region us-west-2");
        expect(command).toContain("--provider-type OIDC");
        expect(command).toContain("--provider-email-attribute email");
        expect(command).toContain("--oidc-client-secret \"$OIDC_CLIENT_SECRET\"");
        expect(command).not.toContain("<client-secret>");
    });

    it("filters only enabled sudo accounts other than the local admin that have an email", () => {
        const users: User[] = [
            {username: "clusteradmin", email: "root@example.invalid", sudo: true, enabled: true},
            {username: "disabled-admin", email: "d@example.invalid", sudo: true, enabled: false},
            {username: "no-email-admin", email: "", sudo: true, enabled: true},
            {username: "plain-user", email: "u@example.invalid", sudo: false, enabled: true},
            {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
        ];
        expect(findEligibleAdmins(users, "clusteradmin").map((u) => u.username)).toEqual(["alex"]);
    });
});

describe("ClusterSetup stages", () => {
    it("shows all three steps as To do on a fresh cluster and never asks for the client secret", async () => {
        renderSetup();
        const step1 = (await screen.findByRole("heading", {name: "1. Create your administrator account"})).closest(".ui-panel") as HTMLElement;
        const step2 = screen.getByRole("heading", {name: "2. Configure your identity provider"}).closest(".ui-panel") as HTMLElement;
        const step3 = screen.getByRole("heading", {name: "3. Sign in with single sign-on"}).closest(".ui-panel") as HTMLElement;

        expect(within(step1).getByText("To do")).toBeInTheDocument();
        expect(within(step2).getByText("To do")).toBeInTheDocument();
        expect(within(step3).getByText("To do")).toBeInTheDocument();

        expect(within(step2).getByText("https://portal.example.invalid/sso/oauth2/callback")).toBeInTheDocument();
        expect(within(step2).getByText("Issuer URL")).toBeInTheDocument();
        expect(within(step2).getByText("Client ID")).toBeInTheDocument();
        expect(within(step2).getByText(/Client secret/)).toBeInTheDocument();
        expect(within(step2).getByRole("button", {name: "Copy redirect URL"})).toBeInTheDocument();
        expect(within(step2).getByRole("button", {name: "Copy sso configure command"})).toBeInTheDocument();
        expect(within(step2).getByText(/--cluster-name sample-cluster/)).toBeInTheDocument();
        expect(within(step2).getByText(/--aws-region us-west-2/)).toBeInTheDocument();
        expect(within(step2).getByText(/--oidc-client-secret "\$OIDC_CLIENT_SECRET"/)).toBeInTheDocument();
        // Never asks for the secret in the portal and never puts placeholder secret text to paste over.
        expect(screen.queryByLabelText(/secret/i)).toBeNull();
        expect(step2.textContent).not.toContain("<client-secret>");
    });

    it("creates an administrator account inline and marks step 1 as Done", async () => {
        const {accounts, listUsers} = renderSetup();
        const createUser = vi.spyOn(accounts, "createUser").mockResolvedValue({
            user: {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
        });

        const user = userEvent.setup();
        await user.type(await screen.findByLabelText("Username"), "alex");
        await user.type(screen.getByLabelText("Email"), "alex@example.invalid");
        listUsers.mockResolvedValue({
            listing: [
                {username: "clusteradmin", email: "", sudo: true, enabled: true},
                {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
            ],
            paginator: {}
        });
        await user.click(screen.getByRole("button", {name: "Create administrator"}));

        await waitFor(() => expect(createUser).toHaveBeenCalledWith({
            user: {username: "alex", email: "alex@example.invalid", sudo: true, login_shell: "/bin/bash"},
            email_verified: false
        }));
        const step1 = screen.getByRole("heading", {name: "1. Create your administrator account"}).closest(".ui-panel") as HTMLElement;
        expect(await within(step1).findByText("Done")).toBeInTheDocument();
        expect(within(step1).getByText("alex")).toBeInTheDocument();
        expect(within(step1).getByText("alex@example.invalid")).toBeInTheDocument();
    });

    it("shows the error and keeps the form when account creation fails", async () => {
        const {accounts} = renderSetup();
        vi.spyOn(accounts, "createUser").mockRejectedValue({
            errorCode: "AUTH_USER_ALREADY_EXISTS",
            message: "username: alex already exists."
        });

        const user = userEvent.setup();
        await user.type(await screen.findByLabelText("Username"), "alex");
        await user.type(screen.getByLabelText("Email"), "alex@example.invalid");
        await user.click(screen.getByRole("button", {name: "Create administrator"}));

        expect(await screen.findByText("username: alex already exists.")).toBeInTheDocument();
        expect(screen.getByLabelText("Username")).toHaveValue("alex");
        expect(screen.getByLabelText("Email")).toHaveValue("alex@example.invalid");
        const step1 = screen.getByRole("heading", {name: "1. Create your administrator account"}).closest(".ui-panel") as HTMLElement;
        expect(within(step1).getByText("To do")).toBeInTheDocument();
    });

    it("shows step 1 Done and steps 2 and 3 To do once an administrator account exists", async () => {
        renderSetup({
            ssoEnabled: false,
            users: [
                {username: "clusteradmin", email: "", sudo: true, enabled: true},
                {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
            ]
        });

        const step1 = (await screen.findByRole("heading", {name: "1. Create your administrator account"})).closest(".ui-panel") as HTMLElement;
        const step2 = screen.getByRole("heading", {name: "2. Configure your identity provider"}).closest(".ui-panel") as HTMLElement;
        const step3 = screen.getByRole("heading", {name: "3. Sign in with single sign-on"}).closest(".ui-panel") as HTMLElement;

        expect(within(step1).getByText("Done")).toBeInTheDocument();
        expect(within(step2).getByText("To do")).toBeInTheDocument();
        expect(within(step3).getByText("To do")).toBeInTheDocument();
        expect(screen.queryByText("Setup is finished")).toBeNull();
    });

    it("keeps step 3 To do, and does not say setup is finished, until signed in with SSO", async () => {
        renderSetup({
            ssoEnabled: true,
            ssoProviderName: "CompanySSO",
            currentUsername: "clusteradmin",
            users: [
                {username: "clusteradmin", email: "", sudo: true, enabled: true},
                {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
            ]
        });

        const step1 = (await screen.findByRole("heading", {name: "1. Create your administrator account"})).closest(".ui-panel") as HTMLElement;
        const step2 = screen.getByRole("heading", {name: "2. Configure your identity provider"}).closest(".ui-panel") as HTMLElement;
        const step3 = screen.getByRole("heading", {name: "3. Sign in with single sign-on"}).closest(".ui-panel") as HTMLElement;

        expect(within(step1).getByText("Done")).toBeInTheDocument();
        expect(within(step2).getByText("Done")).toBeInTheDocument();
        expect(within(step3).getByText("To do")).toBeInTheDocument();
        expect(within(step3).getByRole("button", {name: "Sign out"})).toBeInTheDocument();
        expect(screen.queryByText("Setup is finished")).toBeNull();
    });

    it("marks all three steps Done once signed in with single sign-on as the new administrator", async () => {
        renderSetup({
            ssoEnabled: true,
            ssoProviderName: "CompanySSO",
            currentUsername: "alex",
            users: [
                {username: "clusteradmin", email: "", sudo: true, enabled: true},
                {username: "alex", email: "alex@example.invalid", sudo: true, enabled: true}
            ]
        });

        expect(await screen.findByText("Setup is finished")).toBeInTheDocument();
        const step1 = screen.getByRole("heading", {name: "1. Create your administrator account"}).closest(".ui-panel") as HTMLElement;
        const step2 = screen.getByRole("heading", {name: "2. Configure your identity provider"}).closest(".ui-panel") as HTMLElement;
        const step3 = screen.getByRole("heading", {name: "3. Sign in with single sign-on"}).closest(".ui-panel") as HTMLElement;

        expect(within(step1).getByText("Done")).toBeInTheDocument();
        expect(within(step2).getByText("Done")).toBeInTheDocument();
        expect(within(step3).getByText("Done")).toBeInTheDocument();
    });
});
