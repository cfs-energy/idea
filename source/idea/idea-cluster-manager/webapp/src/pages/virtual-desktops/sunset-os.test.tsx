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

import React from "react";
import {render, screen} from "@testing-library/react";
import {describe, expect, it} from "vitest";
import Utils, {isSunsetBaseOs, SUNSET_BASE_OS, sunsetReplacementTitle} from "../../common/utils";
import {
    allowSunsetBlockedReason,
    describeStackStatus,
    describeSunsetConfirmation,
    stopSunsetBlockedReason,
} from "./virtual-desktop-software-stacks";
import {queueProfileSunsetBlockedReason} from "../hpc/hpc-utils";
import {HpcQueueProfile, VirtualDesktopSoftwareStack} from "../../client/data-model";

describe("soft-sunset OS portal helpers", () => {
    it("orders OS choices newest first within each family and marks sunset OSs as being retired", () => {
        const choices = Utils.getSupportedOSChoices([
            "rhel8",
            "rhel9",
            "rhel10",
            "rocky8",
            "rocky10",
            "ubuntu2204",
            "ubuntu2404",
            "ubuntu2604",
            "windows2019",
            "windows2022",
            "windows2025",
            "amazonlinux2023",
        ]);
        expect(choices.map((c) => c.value)).toEqual([
            "amazonlinux2023",
            "rhel10",
            "rhel9",
            "rhel8",
            "rocky10",
            "rocky8",
            "ubuntu2604",
            "ubuntu2404",
            "ubuntu2204",
            "windows2025",
            "windows2022",
            "windows2019",
        ]);
        for (const choice of choices) {
            if (typeof choice.value === "string" && isSunsetBaseOs(choice.value)) {
                expect(choice.title).toContain("(being retired)");
            } else {
                expect(choice.title).not.toContain("(being retired)");
            }
        }
        expect(Object.keys(SUNSET_BASE_OS).sort()).toEqual([
            "rhel8",
            "rocky8",
            "ubuntu2204",
            "windows2019",
            "windows2022",
        ]);
        expect(sunsetReplacementTitle("rhel8")).toBe("Red Hat Enterprise Linux 10");
        expect(sunsetReplacementTitle("windows2019")).toBe("Windows 2025");
    });

    it("marks sunset stacks clearly in status indicators", () => {
        const blocked: VirtualDesktopSoftwareStack = {
            stack_id: "ss-1",
            base_os: "rhel8",
            enabled: true,
            sunset_state: "blocked",
        };
        const {rerender} = render(<>{describeStackStatus(blocked)}</>);
        expect(screen.getByText("No new desktops (being retired)")).toBeTruthy();

        const allowed: VirtualDesktopSoftwareStack = {
            stack_id: "ss-2",
            base_os: "rhel8",
            enabled: true,
            allow_sunset_os: true,
            sunset_state: "allowed",
        };
        rerender(<>{describeStackStatus(allowed)}</>);
        expect(screen.getByText("Enabled (older OS allowed)")).toBeTruthy();

        const disabled: VirtualDesktopSoftwareStack = {
            stack_id: "ss-3",
            base_os: "rhel8",
            enabled: false,
            sunset_state: "blocked",
        };
        rerender(<>{describeStackStatus(disabled)}</>);
        expect(screen.getByText("Disabled")).toBeTruthy();
    });

    it("gates multi-select Allow/Stop new desktops actions and names OS + replacement in confirmation", () => {
        const rhel8Blocked: VirtualDesktopSoftwareStack = {
            stack_id: "ss-1",
            name: "Legacy RHEL",
            base_os: "rhel8",
            allow_sunset_os: false,
        };
        const win2019Allowed: VirtualDesktopSoftwareStack = {
            stack_id: "ss-2",
            name: "Legacy Win",
            base_os: "windows2019",
            allow_sunset_os: true,
        };
        const rhel10: VirtualDesktopSoftwareStack = {
            stack_id: "ss-3",
            name: "Current RHEL",
            base_os: "rhel10",
        };

        expect(allowSunsetBlockedReason([])).toBeDefined();
        expect(allowSunsetBlockedReason([rhel10])).toBeDefined();
        expect(allowSunsetBlockedReason([rhel8Blocked, rhel10])).toBeDefined();
        expect(allowSunsetBlockedReason([win2019Allowed])).toBeDefined();
        expect(allowSunsetBlockedReason([rhel8Blocked])).toBeUndefined();
        expect(allowSunsetBlockedReason([rhel8Blocked, win2019Allowed])).toBeUndefined();

        expect(stopSunsetBlockedReason([rhel8Blocked])).toBeDefined();
        expect(stopSunsetBlockedReason([win2019Allowed])).toBeUndefined();
        expect(stopSunsetBlockedReason([rhel8Blocked, win2019Allowed])).toBeUndefined();

        const text = describeSunsetConfirmation([rhel8Blocked, win2019Allowed]);
        expect(text).toContain("Red Hat Enterprise Linux 8");
        expect(text).toContain("Red Hat Enterprise Linux 10");
        expect(text).toContain("Windows 2019");
        expect(text).toContain("Windows 2025");
    });

    it("enforces queue profile sunset rule on create and OS switch, without demanding the toggle when editing an existing sunset profile", () => {
        const rhel8NoFlag: HpcQueueProfile = {
            default_job_params: {base_os: "rhel8"},
            allow_sunset_os: false,
        };
        const rhel8WithFlag: HpcQueueProfile = {
            default_job_params: {base_os: "rhel8"},
            allow_sunset_os: true,
        };
        const rhel9Loaded: HpcQueueProfile = {
            default_job_params: {base_os: "rhel9"},
            allow_sunset_os: false,
        };
        const rhel8Loaded: HpcQueueProfile = {
            default_job_params: {base_os: "rhel8"},
            allow_sunset_os: false,
        };

        // Creating on a sunset OS requires the toggle
        const createReason = queueProfileSunsetBlockedReason(true, rhel8NoFlag, {});
        expect(createReason).toContain("Red Hat Enterprise Linux 8");
        expect(createReason).toContain("Red Hat Enterprise Linux 10");
        expect(queueProfileSunsetBlockedReason(true, rhel8WithFlag, {})).toBeUndefined();

        // Switching an existing profile to a sunset OS requires the toggle
        expect(queueProfileSunsetBlockedReason(false, rhel8NoFlag, rhel9Loaded)).toBeDefined();
        expect(queueProfileSunsetBlockedReason(false, rhel8WithFlag, rhel9Loaded)).toBeUndefined();

        // Editing an existing profile already on rhel8 does NOT demand the toggle
        expect(queueProfileSunsetBlockedReason(false, rhel8NoFlag, rhel8Loaded)).toBeUndefined();
    });
});
