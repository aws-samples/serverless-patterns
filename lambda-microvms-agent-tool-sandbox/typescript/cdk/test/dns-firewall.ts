import { Template } from 'aws-cdk-lib/assertions';

const WILDCARD = '*';
const SUBDOMAINS = '*.';

interface Ref {
  Ref: string;
}

type Domains = string[] | Ref;

const matches = (pattern: string, domain: string): boolean => pattern === WILDCARD
  || pattern === domain
  || (pattern.startsWith(SUBDOMAINS) && domain.endsWith(pattern.slice(1)));

/**
 * Answers a DNS name the way the stack's DNS Firewall rule group does: the first rule in priority order whose domain list matches decides.
 */
export const resolves = (template: Template, domain: string): boolean => {
  const parameters = template.toJSON().Parameters;
  const lists = template.findResources('AWS::Route53Resolver::FirewallDomainList');
  const domainsOf = (id: string): string[] => {
    const domains: Domains = lists[id].Properties.Domains;

    return Array.isArray(domains) ? domains : parameters[domains.Ref].Default.split(',');
  };
  const [group] = Object.values(template.findResources('AWS::Route53Resolver::FirewallRuleGroup'));
  const rules = [...group.Properties.FirewallRules].sort((first, second) => first.Priority - second.Priority);
  const decisive = rules.find((rule) => domainsOf(rule.FirewallDomainListId['Fn::GetAtt'][0]).some((pattern) => matches(pattern, domain)));

  return decisive?.Action === 'ALLOW';
};
