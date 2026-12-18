import {choiceLabel, cronReading, fieldLabel, settingText} from './catalog-settings-section';

describe('settings labels', () => {
    it('reads config words as sentence case, keeping acronyms and values that are already prose', () => {
        expect(choiceLabel('stop_on_idle')).toBe('Stop on idle');
        expect(choiceLabel('VIRTUAL')).toBe('Virtual');
        expect(choiceLabel('aws-managed')).toBe('AWS managed');
        expect(choiceLabel('fsx_lustre')).toBe('FSx lustre');
        expect(choiceLabel('t3.large')).toBe('t3.large');
        expect(choiceLabel('us-east-1')).toBe('us-east-1');
        expect(choiceLabel('')).toBe('None');
        expect(choiceLabel('Already fine')).toBe('Already fine');
    });

    it('drops a section title the label repeats', () => {
        expect(fieldLabel('Amazon Bedrock enabled', 'Amazon Bedrock')).toBe('Enabled');
        expect(fieldLabel('Amazon Bedrock', 'Amazon Bedrock')).toBe('Amazon Bedrock');
        expect(fieldLabel('Idle timeout (min)', 'Desktop policy')).toBe('Idle timeout (min)');
    });

    it('summarises a value as text, leaving secrets and empty values out', () => {
        const setting = (value_type: any) => ({value_type} as any);
        expect(settingText(setting('boolean'), true)).toBe('On');
        expect(settingText(setting('enum'), 'stop_on_idle')).toBe('Stop on idle');
        expect(settingText(setting('secret'), 'arn:aws:x')).toBeUndefined();
        expect(settingText(setting('list'), [])).toBeUndefined();
        expect(settingText(setting('integer'), 5)).toBe('5');
    });
});

describe('cronReading', () => {
    it('reads the daily and weekly AWS forms and leaves the rest raw', () => {
        expect(cronReading('cron(0 5 * * ? *)')).toBe('Daily at 05:00 UTC');
        expect(cronReading('cron(30 22 ? * SUN *)')).toBe('Sundays at 22:30 UTC');
        expect(cronReading('cron(0 5 1 * ? *)')).toBeUndefined();
        expect(cronReading('rate(1 day)')).toBeUndefined();
    });
});
