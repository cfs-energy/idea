/*
 * A stopped GPU desktop whose size is unavailable in its own zone: say so before Start, and offer a
 * like-for-like size that has capacity there. Changing the size keeps the desktop's disk, files,
 * address and zone, and the size it had is kept for "Switch back".
 */
import React, {useEffect, useState} from "react";
import {Box, Button, Link, SpaceBetween, StatusIndicator} from "@cloudscape-design/components";
import {VirtualDesktopClient} from "../../../client";
import {VirtualDesktopSession} from "../../../client/data-model";
import {AppContext} from "../../../common";
import {AvailabilityBars, levelOf, likeForLike} from "../../../components/availability/availability";
import {colorBorderDividerDefault} from "@cloudscape-design/design-tokens";

const GPU_SIZE = /^(g|gr|p)\d/

interface Props {
    session: VirtualDesktopSession
    client: VirtualDesktopClient
    onStart?: (session: VirtualDesktopSession) => Promise<boolean>
}

interface Reading {
    unavailable: boolean
    alternative?: any
    current?: any
}

function gpuText(info: any): string {
    const gpu = info?.GpuInfo?.Gpus?.[0]
    return gpu ? `${gpu.Name} ${Math.round((gpu.MemoryInfo?.SizeInMiB ?? 0) / 1024)} GB` : 'None'
}

export default function ScarceSizeNotice(props: Props) {
    const {session} = props
    const type = session.server?.instance_type ?? ''
    const stopped = session.state === 'STOPPED' && !session.hibernation_enabled
    const [reading, setReading] = useState<Reading | undefined>()
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | undefined>()

    useEffect(() => {
        setReading(undefined)
        if (!stopped || !GPU_SIZE.test(type)) {
            return
        }
        let cancelled = false
        AppContext.get().client().virtualDesktopUtils().listAllowedInstanceTypesForSession({session})
            .then(result => {
                const listing: any[] = result.listing ?? []
                const current = listing.find(t => t.InstanceType === type)
                const zone = current?.IdeaAvailability?.desktop_zone
                if (cancelled || !current || !zone) {
                    return
                }
                setReading({
                    unavailable: levelOf(current, zone) === 'unavailable',
                    alternative: likeForLike(current, listing, zone),
                    current: current,
                })
            })
            .catch(() => undefined) // a hint only: no reading, no notice
        return () => {
            cancelled = true
        }
    }, [session.idea_session_id, type, stopped])

    const changeTo = async (instanceType: string, start: boolean) => {
        setBusy(true)
        setError(undefined)
        try {
            const result = await props.client.updateSession({
                session: {
                    idea_session_id: session.idea_session_id,
                    server: {instance_id: session.server?.instance_id, instance_type: instanceType},
                }
            })
            setOpen(false)
            if (start && result.session) {
                await props.onStart?.(result.session)
            }
        } catch (e: any) {
            setError(e?.message ?? `Could not change the size to ${instanceType}.`)
        } finally {
            setBusy(false)
        }
    }

    const previous = session.previous_instance_type
    const switchBack = stopped && previous && previous !== type
        ? <Box variant="small" color="text-body-secondary">
            Switched from {previous}. <Link variant="primary" fontSize="body-s" onFollow={() => changeTo(previous, false)}>Switch back</Link>
        </Box>
        : null

    if (!reading?.unavailable) {
        return <>{switchBack}{error && <StatusIndicator type="error">{error}</StatusIndicator>}</>
    }

    const unavailableLine = <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
        <AvailabilityBars level="unavailable"/>
        <Box variant="small" color="text-status-error" fontWeight="bold">{type} is unavailable in this desktop's zone right now</Box>
    </span>

    if (!reading.alternative) {
        return <SpaceBetween size="xxs">
            {unavailableLine}
            <Box variant="small" color="text-body-secondary">Starting will probably fail. If it does, nothing changes: the desktop stays stopped with everything on it.</Box>
            {switchBack}
        </SpaceBetween>
    }

    const alt = reading.alternative
    if (!open) {
        return <SpaceBetween size="xxs">
            {unavailableLine}
            <Box variant="small" color="text-body-secondary">
                Starting will probably fail. <Link variant="primary" fontSize="body-s" onFollow={() => setOpen(true)}>Start on {alt.InstanceType} instead</Link>
            </Box>
            {switchBack}
        </SpaceBetween>
    }

    const cell = (text: React.ReactNode, strong = false) => <Box variant="small" fontWeight={strong ? 'bold' : 'normal'}>{text}</Box>
    const muted = (text: string) => <Box variant="small" color="text-body-secondary">{text}</Box>
    const gib = (t: any) => `${Math.round((t?.MemoryInfo?.SizeInMiB ?? 0) / 1024)} GiB`
    return <div style={{border: `1px solid ${colorBorderDividerDefault}`, borderRadius: '12px', padding: '12px 14px'}}>
        <SpaceBetween size="xs">
            <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
                <AvailabilityBars level="available"/>
                <Box variant="small" fontWeight="bold">{alt.InstanceType} has capacity in this zone</Box>
            </span>
            <div role="table" aria-label="Size comparison" style={{display: 'grid', gridTemplateColumns: 'auto repeat(2, minmax(0, 1fr))', gap: '2px 14px', fontVariantNumeric: 'tabular-nums'}}>
                <span role="row" style={{display: 'contents'}}><span/>{muted('Now')}{muted('Start on')}</span>
                <span role="row" style={{display: 'contents'}}>{muted('CPU')}{cell(`${reading.current?.VCpuInfo?.DefaultVCpus} vCPU`)}{cell(`${alt.VCpuInfo?.DefaultVCpus} vCPU`)}</span>
                <span role="row" style={{display: 'contents'}}>{muted('Memory')}{cell(gib(reading.current))}{cell(gib(alt))}</span>
                <span role="row" style={{display: 'contents'}}>{muted('GPU')}{cell(gpuText(reading.current))}{cell(gpuText(alt), true)}</span>
            </div>
            <Box variant="small" color="text-body-secondary">Same disk, files, IP address and zone. You can switch back whenever it is stopped.</Box>
            {error && <StatusIndicator type="error">{error}</StatusIndicator>}
            <SpaceBetween size="xs" direction="horizontal">
                <Button variant="primary" loading={busy} onClick={() => changeTo(alt.InstanceType, true)}>Start on {alt.InstanceType}</Button>
                <Button variant="link" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            </SpaceBetween>
        </SpaceBetween>
    </div>
}
