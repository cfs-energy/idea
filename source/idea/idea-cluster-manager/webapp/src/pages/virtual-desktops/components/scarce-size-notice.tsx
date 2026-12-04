/*
 * What a stopped desktop's size needs before Start, on its card:
 * - Unavailable in its own zone: say so, and offer a like-for-like size that reads Available there.
 * - A previous-generation type, or one no longer offered: offer the current size of the same kind.
 * Changing the size keeps the desktop's disk, files, address and zone, and the size it had is kept
 * for "Switch back".
 */
import React, {useEffect, useState} from "react";
import {Box, Button, Link, SpaceBetween, StatusIndicator} from "@cloudscape-design/components";
import {VirtualDesktopClient} from "../../../client";
import {VirtualDesktopSession} from "../../../client/data-model";
import {AppContext} from "../../../common";
import {AvailabilityBars, levelOf, likeForLike, needsNewerSize, newerLikeForLike} from "../../../components/availability/availability";
import {colorBorderDividerDefault} from "@cloudscape-design/design-tokens";

interface Props {
    session: VirtualDesktopSession
    client: VirtualDesktopClient
    onStart?: (session: VirtualDesktopSession) => Promise<boolean>
}

interface Reading {
    current: any
    unavailable: boolean
    alternative?: any
    reason?: 'previous' | 'withdrawn'
    newer?: any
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
        setOpen(false)
        if (!stopped || !type) {
            return
        }
        let cancelled = false
        AppContext.get().client().virtualDesktopUtils().listAllowedInstanceTypesForSession({session})
            .then(result => {
                const listing: any[] = result.listing ?? []
                const current: any = result.current ?? listing.find(t => t.InstanceType === type)
                if (cancelled || !current) {
                    return
                }
                const zone = current.IdeaAvailability?.desktop_zone
                const reason = needsNewerSize(current, listing)
                setReading({
                    current: current,
                    unavailable: !!zone && levelOf(current, zone) === 'unavailable',
                    alternative: zone ? likeForLike(current, listing, zone) : undefined,
                    reason: reason,
                    newer: reason ? newerLikeForLike(current, listing, zone) : undefined,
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
    const errorLine = error && <StatusIndicator type="error">{error}</StatusIndicator>

    // which offer applies: capacity first, then generation
    const offer = reading?.unavailable
        ? (reading.alternative ? {target: reading.alternative, start: true} : undefined)
        : (reading?.newer ? {target: reading.newer, start: false} : undefined)

    if (!reading || (!reading.unavailable && !offer)) {
        return <>{switchBack}{errorLine}</>
    }

    const headline = reading.unavailable
        ? <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
            <AvailabilityBars level="unavailable"/>
            <Box variant="small" color="text-status-error" fontWeight="bold">{type} is unavailable in this desktop's zone right now</Box>
        </span>
        : <Box variant="small" fontWeight="bold">{reading.reason === 'withdrawn'
            ? `${type} is no longer offered for new desktops`
            : `${type} is a previous-generation type`}</Box>

    if (!offer) {
        return <SpaceBetween size="xxs">
            {headline}
            <Box variant="small" color="text-body-secondary">Starting will probably fail. If it does, nothing changes: the desktop stays stopped with everything on it.</Box>
            {switchBack}
        </SpaceBetween>
    }

    const target = offer.target
    const action = offer.start ? `Start on ${target.InstanceType}` : `Move to ${target.InstanceType}`
    if (!open) {
        return <SpaceBetween size="xxs">
            {headline}
            <Box variant="small" color="text-body-secondary">
                {reading.unavailable
                    ? <>Starting will probably fail. <Link variant="primary" fontSize="body-s" onFollow={() => setOpen(true)}>Start on {target.InstanceType} instead</Link></>
                    : <>{target.InstanceType} is current, with the same CPU and memory or more. <Link variant="primary" fontSize="body-s" onFollow={() => setOpen(true)}>Move to {target.InstanceType}</Link></>}
            </Box>
            {switchBack}
            {errorLine}
        </SpaceBetween>
    }

    const current = reading.current
    const hasGpu = !!(current?.GpuInfo?.Gpus?.length || target?.GpuInfo?.Gpus?.length)
    const cell = (text: React.ReactNode, strong = false) => <Box variant="small" fontWeight={strong ? 'bold' : 'normal'}>{text}</Box>
    const muted = (text: string) => <Box variant="small" color="text-body-secondary">{text}</Box>
    const gib = (t: any) => `${Math.round((t?.MemoryInfo?.SizeInMiB ?? 0) / 1024)} GiB`
    return <div style={{border: `1px solid ${colorBorderDividerDefault}`, borderRadius: '12px', padding: '12px 14px'}}>
        <SpaceBetween size="xs">
            {reading.unavailable
                ? <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
                    <AvailabilityBars level="available"/>
                    <Box variant="small" fontWeight="bold">{target.InstanceType} has capacity in this zone</Box>
                </span>
                : <Box variant="small" fontWeight="bold">{target.InstanceType} is the current {/^[a-z]+/.exec(target.InstanceType)?.[0]} type</Box>}
            <div role="table" aria-label="Size comparison" style={{display: 'grid', gridTemplateColumns: 'auto repeat(2, minmax(0, 1fr))', gap: '2px 14px', fontVariantNumeric: 'tabular-nums'}}>
                <span role="row" style={{display: 'contents'}}><span/>{muted('Now')}{muted(offer.start ? 'Start on' : 'Move to')}</span>
                <span role="row" style={{display: 'contents'}}>{muted('CPU')}{cell(`${current?.VCpuInfo?.DefaultVCpus} vCPU`)}{cell(`${target.VCpuInfo?.DefaultVCpus} vCPU`)}</span>
                <span role="row" style={{display: 'contents'}}>{muted('Memory')}{cell(gib(current))}{cell(gib(target))}</span>
                {hasGpu && <span role="row" style={{display: 'contents'}}>{muted('GPU')}{cell(gpuText(current))}{cell(gpuText(target), true)}</span>}
            </div>
            <Box variant="small" color="text-body-secondary">Same disk, files, IP address and zone. You can switch back whenever it is stopped.</Box>
            {errorLine}
            <SpaceBetween size="xs" direction="horizontal">
                <Button variant="primary" loading={busy} onClick={() => changeTo(target.InstanceType, offer.start)}>{action}</Button>
                <Button variant="link" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            </SpaceBetween>
        </SpaceBetween>
    </div>
}
