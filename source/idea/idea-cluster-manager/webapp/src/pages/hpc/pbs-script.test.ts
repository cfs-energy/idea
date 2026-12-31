import {
    buildSamplePbsScript,
    parsePbsScript,
    suggestRaisedWalltime,
    updatePbsDirective,
} from './pbs-script';

describe('pbs-script parser and writer', () => {
    it('parses directives with odd spacing, tabs, comments, and ignores executable body lines', () => {
        const script = [
            '#!/bin/bash',
            '# Leading comment',
            '#PBS   -P\tcfd-aero   # inline comment',
            '#PBS -q   high',
            '#PBS -l  nodes=4,instance_type=c8i.8xlarge,walltime=12:00:00',
            '',
            'echo "running"',
            '#PBS -P ignored_after_body',
            '#PBS -q ignored_queue',
        ].join('\n');

        const parsed = parsePbsScript(script);
        expect(parsed.project).toEqual({kind: 'value', value: 'cfd-aero'});
        expect(parsed.queue).toEqual({kind: 'value', value: 'high'});
        expect(parsed.nodes).toEqual({kind: 'value', value: 4});
        expect(parsed.instanceType).toEqual({kind: 'value', value: 'c8i.8xlarge'});
        expect(parsed.walltime).toEqual({kind: 'value', value: '12:00:00'});
        expect(parsed.hasProjectLine).toBe(true);
    });

    it('never confuses lowercase -p priority with -P project', () => {
        const parsed = parsePbsScript('#!/bin/bash\n#PBS -p 10\necho hi\n');
        expect(parsed.project).toEqual({kind: 'unset'});
        expect(parsed.hasProjectLine).toBe(false);
    });

    it('marks duplicates, fallback instance lists, and -l select= as set in the script and never overwrites them', () => {
        const script = [
            '#!/bin/bash',
            '#PBS -P proj-a',
            '#PBS -P proj-b',
            '#PBS -l select=2:ncpus=16:instance_type=c8i.4xlarge',
            '#PBS -l walltime=04:00:00',
            'mpirun solver',
        ].join('\n');

        const parsed = parsePbsScript(script);
        expect(parsed.project.kind).toBe('script');
        expect(parsed.nodes.kind).toBe('script');
        expect(parsed.instanceType.kind).toBe('script');
        expect(parsed.hasSelect).toBe(true);
        expect(parsed.walltime).toEqual({kind: 'value', value: '04:00:00'});

        // Attempting to update script-controlled fields leaves the script byte-for-byte identical
        expect(updatePbsDirective(script, 'project', 'other')).toBe(script);
        expect(updatePbsDirective(script, 'nodes', '8')).toBe(script);
        expect(updatePbsDirective(script, 'instanceType', 'm8i.4xlarge')).toBe(script);
    });

    it('preserves CRLF line endings and every untouched line byte-for-byte on update', () => {
        const script = [
            '#!/bin/bash',
            '# keep   weird   spacing   here',
            '#PBS -N wing_sweep',
            '#PBS -V -P cfd-aero -q normal',
            '#PBS -l nodes=2,instance_type=c8i.4xlarge',
            'echo "Bob\u2019s run, caf\u00e9"',
            '',
        ].join('\r\n');

        const updated = updatePbsDirective(
            updatePbsDirective(script, 'instanceType', 'c8i.8xlarge'),
            'project',
            'crash-sim'
        );

        expect(updated).toBe(
            [
                '#!/bin/bash',
                '# keep   weird   spacing   here',
                '#PBS -N wing_sweep',
                '#PBS -V -P crash-sim -q normal',
                '#PBS -l nodes=2,instance_type=c8i.8xlarge',
                'echo "Bob\u2019s run, caf\u00e9"',
                '',
            ].join('\r\n')
        );
    });

    it('handles scripts with no shebang and inserts new directives at the top', () => {
        const script = 'echo "hello"\n';
        const withProject = updatePbsDirective(script, 'project', 'genomics');
        expect(withProject).toBe('#PBS -P genomics\necho "hello"\n');

        const withQueue = updatePbsDirective(withProject, 'queue', 'himem');
        expect(withQueue).toBe('#PBS -P genomics\n#PBS -q himem\necho "hello"\n');
    });

    it('removes a directive cleanly when cleared, keeping sibling flags/resources intact', () => {
        const script = [
            '#!/bin/bash',
            '#PBS -V -q normal',
            '#PBS -l nodes=2,instance_type=c8i.4xlarge',
            '#PBS -l walltime=04:00:00',
            'echo done',
        ].join('\n');

        const cleared = updatePbsDirective(
            updatePbsDirective(
                updatePbsDirective(script, 'queue', ''),
                'instanceType',
                ''
            ),
            'walltime',
            ''
        );
        expect(cleared).toBe([
            '#!/bin/bash',
            '#PBS -V',
            '#PBS -l nodes=2',
            'echo done',
        ].join('\n'));
    });

    it('keeps directiveFingerprint stable when only shell body lines change', () => {
        const a = '#!/bin/bash\n#PBS -P cfd-aero\necho step 1\n';
        const b = '#!/bin/bash\n#PBS -P cfd-aero\necho step 2\n';
        const c = '#!/bin/bash\n#PBS -P crash-sim\necho step 2\n';
        expect(parsePbsScript(a).directiveFingerprint).toBe(parsePbsScript(b).directiveFingerprint);
        expect(parsePbsScript(b).directiveFingerprint).not.toBe(parsePbsScript(c).directiveFingerprint);
    });

    it('builds a sample script from real user project, queue, and size', () => {
        const sample = buildSamplePbsScript({
            project: 'cfd-aero',
            queue: 'normal',
            instanceType: 'c8i.4xlarge',
        });
        const parsed = parsePbsScript(sample);
        expect(parsed.project).toEqual({kind: 'value', value: 'cfd-aero'});
        expect(parsed.queue).toEqual({kind: 'value', value: 'normal'});
        expect(parsed.instanceType).toEqual({kind: 'value', value: 'c8i.4xlarge'});
        expect(parsed.nodes).toEqual({kind: 'value', value: 1});
    });

    it('suggests doubled walltime capped at 168 hours', () => {
        expect(suggestRaisedWalltime('04:00:00')).toBe('08:00:00');
        expect(suggestRaisedWalltime('100:00:00')).toBe('168:00:00');
        expect(suggestRaisedWalltime(undefined)).toBe('08:00:00');
    });

    it('treats -R as a flag taking an argument so the next token is not misread', () => {
        const script = '#!/bin/bash\n#PBS -R -P -P cfd-aero\necho ok\n';
        const parsed = parsePbsScript(script);
        expect(parsed.project).toEqual({kind: 'value', value: 'cfd-aero'});
    });

    it('treats -l lists with bare entries (no =) or quoted values as Set in the script without corrupting them', () => {
        const withBare = '#!/bin/bash\n#PBS -P cfd-aero\n#PBS -l nodes=2,exclusive\necho ok\n';
        const parsedBare = parsePbsScript(withBare);
        expect(parsedBare.nodes.kind).toBe('script');
        expect(updatePbsDirective(withBare, 'nodes', '4')).toBe(withBare);

        const withQuotes = '#!/bin/bash\n#PBS -P cfd-aero\n#PBS -l "nodes=2,walltime=02:00:00"\necho ok\n';
        const parsedQuotes = parsePbsScript(withQuotes);
        expect(parsedQuotes.nodes.kind).toBe('script');
        expect(parsedQuotes.walltime.kind).toBe('script');
        expect(updatePbsDirective(withQuotes, 'nodes', '4')).toBe(withQuotes);
        expect(updatePbsDirective(withQuotes, 'walltime', '04:00:00')).toBe(withQuotes);
    });
});
