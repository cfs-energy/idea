import {
    formatInstanceSizeLabel,
    isArmInstance,
    pickDefaultNonArmInstance,
    pickHigherMemoryInstance,
} from './instance-size';
import {SocaInstanceTypeOptions} from '../../client/data-model';

describe('instance-size formatting and selection', () => {
    const opts = new Map<string, SocaInstanceTypeOptions>([
        ['c8i.4xlarge', {name: 'c8i.4xlarge', default_vcpu_count: 16, memory: {value: 32, unit: 'gib'}, architecture: 'x86_64'}],
        ['m8i.4xlarge', {name: 'm8i.4xlarge', default_vcpu_count: 16, memory: {value: 64, unit: 'gib'}, architecture: 'x86_64'}],
        ['c8g.4xlarge', {name: 'c8g.4xlarge', default_vcpu_count: 16, memory: {value: 32, unit: 'gib'}, architecture: 'arm64'}],
        ['r8g.4xlarge', {name: 'r8g.4xlarge', default_vcpu_count: 16, memory: {value: 128, unit: 'gib'}, architecture: 'arm64'}],
        ['g6.4xlarge', {name: 'g6.4xlarge', default_vcpu_count: 16, memory: {value: 65536, unit: 'mib'}, architecture: 'x86_64', gpu_count: 1, gpu_name: 'L4'}],
    ]);

    it('formats specs first and EC2 instance type second, including GPU and price', () => {
        expect(formatInstanceSizeLabel('c8i.4xlarge', opts.get('c8i.4xlarge'), 0.7459))
            .toBe('16 vCPU · 32 GiB · $0.75/hr (c8i.4xlarge)');
        expect(formatInstanceSizeLabel('g6.4xlarge', opts.get('g6.4xlarge'), 1.3232))
            .toBe('16 vCPU · 64 GiB · 1× L4 GPU · $1.32/hr (g6.4xlarge)');
    });

    it('flags Graviton/ARM sizes clearly and never prints $0 when price is unknown', () => {
        expect(formatInstanceSizeLabel('c8g.4xlarge', opts.get('c8g.4xlarge'), 0.638))
            .toBe('16 vCPU · 32 GiB · $0.64/hr · needs ARM software (c8g.4xlarge)');
        const unpriced = formatInstanceSizeLabel('c8i.4xlarge', opts.get('c8i.4xlarge'), undefined);
        expect(unpriced).toBe('16 vCPU · 32 GiB (c8i.4xlarge)');
        expect(unpriced).not.toContain('$0');
    });

    it('detects ARM even when server metadata omits architecture', () => {
        expect(isArmInstance('m8g.2xlarge')).toBe(true);
        expect(isArmInstance('c7gd.4xlarge')).toBe(true);
        expect(isArmInstance('c8i.4xlarge')).toBe(false);
        expect(isArmInstance('g6.4xlarge')).toBe(false);
    });

    it('never picks an ARM instance as the default sample size', () => {
        expect(pickDefaultNonArmInstance(['c8g.4xlarge', 'c8i.4xlarge'], opts)).toBe('c8i.4xlarge');
        expect(pickDefaultNonArmInstance(['c8g.4xlarge', 'r8g.4xlarge'], opts)).toBeUndefined();
    });

    it('picks the next larger non-ARM memory size for OOM recovery', () => {
        expect(pickHigherMemoryInstance('c8i.4xlarge', ['c8g.4xlarge', 'r8g.4xlarge', 'm8i.4xlarge'], opts))
            .toBe('m8i.4xlarge');
    });

    it('describes queue sizes in words without listing raw EC2 type names', async () => {
        const mod: Record<string, unknown> = await import('./instance-size');
        expect(typeof mod.formatQueueSizesSummary).toBe('function');
        const formatQueueSizesSummary = mod.formatQueueSizesSummary as (
            queue: {name?: string; architecture?: string; instance_types?: string[]},
            optionsByName: ReadonlyMap<string, SocaInstanceTypeOptions>
        ) => string;
        const text = formatQueueSizesSummary(
            {name: 'normal', architecture: 'x86_64', instance_types: ['c8i.4xlarge', 'm8i.4xlarge']},
            opts
        );
        expect(text).toContain('16 vCPU');
        expect(text).toContain('32 to 64 GiB');
        expect(text).not.toContain('c8i.4xlarge');
        expect(text).not.toContain('m8i.4xlarge');
    });
});
