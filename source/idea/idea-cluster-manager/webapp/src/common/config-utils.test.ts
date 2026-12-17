import ConfigUtils from './config-utils';

describe('ALB URLs', () => {
    it('has no URL without a DNS name', () => {
        expect(ConfigUtils.getInternalAlbUrl({})).toBeUndefined();
        expect(ConfigUtils.getInternalAlbUrl({load_balancers: {internal_alb: {load_balancer_dns_name: ''}}})).toBeUndefined();
        expect(ConfigUtils.getExternalAlbUrl({load_balancers: {external_alb: {}}})).toBeUndefined();
    });
    it('prefers the custom name, then the load balancer name', () => {
        expect(ConfigUtils.getInternalAlbUrl({load_balancers: {internal_alb: {load_balancer_dns_name: 'alb.example.com'}}})).toBe('https://alb.example.com');
        expect(ConfigUtils.getInternalAlbUrl({load_balancers: {internal_alb: {load_balancer_dns_name: 'alb.example.com', certificates: {custom_dns_name: 'portal.example.com'}}}})).toBe('https://portal.example.com');
        expect(ConfigUtils.getExternalAlbUrl({load_balancers: {external_alb: {custom_dns_name: 'old.example.com'}}})).toBe('https://old.example.com');
    });
});
