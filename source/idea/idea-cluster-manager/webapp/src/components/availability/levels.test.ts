import { describe, it, expect } from 'vitest';
import { asAvailabilityReading, availabilityLabel, likeForLike, newerLikeForLike, readingFromReadings, readingOf } from './levels';

const makeSize = (
    name: string,
    cpus: number,
    gib: number,
    opts: {
        arch?: string;
        gpus?: { Manufacturer: string; Name: string; Count?: number }[];
        level?: string;
        zones?: Record<string, string>;
        current?: boolean;
    } = {},
) => ({
    InstanceType: name,
    CurrentGeneration: opts.current ?? true,
    VCpuInfo: { DefaultVCpus: cpus },
    MemoryInfo: { SizeInMiB: gib * 1024 },
    ProcessorInfo: { SupportedArchitectures: [opts.arch ?? 'x86_64'] },
    GpuInfo: opts.gpus ? { Gpus: opts.gpus } : undefined,
    IdeaAvailability: {
        level: opts.level ?? 'available',
        ...(opts.zones ? { zones: opts.zones } : {}),
    },
});

describe('likeForLike GPU matching', () => {
    const l40s2xl = makeSize('g6e.2xlarge', 8, 64, {
        level: 'unavailable',
        gpus: [{ Manufacturer: 'NVIDIA', Name: 'L40S', Count: 1 }],
    });
    const t4_4xl = makeSize('g4dn.4xlarge', 16, 64, {
        level: 'available',
        gpus: [{ Manufacturer: 'NVIDIA', Name: 'T4', Count: 1 }],
    });
    const rtxPro = makeSize('g7e.2xlarge', 8, 64, {
        level: 'available',
        gpus: [{ Manufacturer: 'NVIDIA', Name: 'RTX PRO 6000', Count: 1 }],
    });
    const l40s4xl = makeSize('g6e.4xlarge', 16, 128, {
        level: 'available',
        gpus: [{ Manufacturer: 'NVIDIA', Name: 'L40S', Count: 1 }],
    });
    const l40s12xl = makeSize('g6e.12xlarge', 48, 384, {
        level: 'available',
        gpus: [{ Manufacturer: 'NVIDIA', Name: 'L40S', Count: 4 }],
    });

    it('never substitutes a different GPU model even from the same manufacturer', () => {
        expect(likeForLike(l40s2xl, [l40s2xl, t4_4xl, rtxPro])).toBeUndefined();
    });

    it('offers the smallest available size with the same GPU model and at least as many GPUs', () => {
        expect(likeForLike(l40s2xl, [l40s2xl, t4_4xl, l40s12xl, l40s4xl])?.InstanceType).toBe('g6e.4xlarge');
    });

    it('never substitutes fewer GPUs of the same model', () => {
        const fourL4 = makeSize('g6.12xlarge', 48, 192, {
            level: 'unavailable',
            gpus: [{ Manufacturer: 'NVIDIA', Name: 'L4', Count: 4 }],
        });
        const oneL4BiggerCpu = makeSize('g6.16xlarge', 64, 256, {
            level: 'available',
            gpus: [{ Manufacturer: 'NVIDIA', Name: 'L4', Count: 1 }],
        });
        const fourL4Bigger = makeSize('g6.24xlarge', 96, 384, {
            level: 'available',
            gpus: [{ Manufacturer: 'NVIDIA', Name: 'L4', Count: 4 }],
        });
        expect(likeForLike(fourL4, [fourL4, oneL4BiggerCpu])).toBeUndefined();
        expect(likeForLike(fourL4, [fourL4, oneL4BiggerCpu, fourL4Bigger])?.InstanceType).toBe('g6.24xlarge');
    });

    it('matches CPU-only sizes only with CPU-only sizes', () => {
        const m7i = makeSize('m7i.2xlarge', 8, 32, { level: 'unavailable' });
        const m7a = makeSize('m7a.2xlarge', 8, 32, { level: 'available' });
        expect(likeForLike(m7i, [m7i, t4_4xl])).toBeUndefined();
        expect(likeForLike(m7i, [m7i, t4_4xl, m7a])?.InstanceType).toBe('m7a.2xlarge');
    });

    it('also applies GPU model and count matching in newerLikeForLike', () => {
        const oldT4 = makeSize('g4dn.2xlarge', 8, 32, {
            current: false,
            gpus: [{ Manufacturer: 'NVIDIA', Name: 'T4', Count: 1 }],
        });
        expect(newerLikeForLike(oldT4, [oldT4, l40s4xl])).toBeUndefined();
    });
});

describe('confirmed vs likely availability readings', () => {
    it('prints Likely available unless the reading is confirmed', () => {
        expect(availabilityLabel('available')).toBe('Likely available');
        expect(availabilityLabel({ level: 'available' })).toBe('Likely available');
        expect(availabilityLabel({ level: 'available', confirmed: false })).toBe('Likely available');
        expect(availabilityLabel({ level: 'available', confirmed: true })).toBe('Available');
        expect(availabilityLabel({ level: 'limited', confirmed: true })).toBe('Limited');
        expect(availabilityLabel({ level: 'unavailable', confirmed: true })).toBe('Unavailable');
    });

    it('reads confirmed from IdeaAvailability and scheduler readings maps', () => {
        const unconfirmed = { IdeaAvailability: { level: 'available', confirmed: false, zones: { 'us-east-2a': 'available' } } };
        const confirmed = { IdeaAvailability: { level: 'available', confirmed: true, confirmed_zones: ['us-east-2a'], zones: { 'us-east-2a': 'available', 'us-east-2b': 'available' } } };
        expect(readingOf(unconfirmed)).toEqual({ level: 'available', confirmed: false });
        expect(readingOf(confirmed)).toEqual({ level: 'available', confirmed: true });
        expect(readingOf(confirmed, 'us-east-2a')).toEqual({ level: 'available', confirmed: true });
        // a launch in one zone proves nothing about another
        expect(readingOf(confirmed, 'us-east-2b')).toEqual({ level: 'available', confirmed: false });

        const readings = {
            'g6.2xlarge': { level: 'available', confirmed: true },
            'g7e': { level: 'available', confirmed: false },
        };
        expect(readingFromReadings(readings, 'g6.2xlarge')).toEqual({ level: 'available', confirmed: true });
        expect(readingFromReadings(readings, 'g7e.2xlarge')).toEqual({ level: 'available', confirmed: false });
        expect(asAvailabilityReading('available')).toEqual({ level: 'available', confirmed: false });
        expect(asAvailabilityReading({ level: 'available', confirmed: true })).toEqual({ level: 'available', confirmed: true });
        expect(asAvailabilityReading('unknown')).toBeUndefined();
    });
});
