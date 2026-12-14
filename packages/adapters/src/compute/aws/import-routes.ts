import {
  DescribeListenersCommand,
  DescribeRulesCommand,
  DescribeTargetGroupsCommand,
  ElasticLoadBalancingV2Client,
  type Action,
} from "@aws-sdk/client-elastic-load-balancing-v2";
import { mapConcurrent } from "@repo/core";
import type { Config, Request } from "./import-data";
import { pages, usingClient } from "./import-utils";

// Follow only target groups in the selected services. Shared listeners can
// contain routes, conditions and authentication settings for other tenants.
export async function routeRules(arns: string[], config: Config, request: Request) {
  const routes = new Map<string, Set<string>>(arns.map((arn) => [arn, new Set()]));
  if (!routes.size) return routes;
  return usingClient(new ElasticLoadBalancingV2Client(config), async (client) => {
    const balancers = new Set<string>();
    const targets = Array.from(routes.keys());
    for (let i = 0; i < targets.length; i += 20) {
      const groups = await client.send(
        new DescribeTargetGroupsCommand({ TargetGroupArns: targets.slice(i, i + 20) }),
        request,
      );
      for (const group of groups.TargetGroups ?? [])
        for (const arn of group.LoadBalancerArns ?? []) balancers.add(arn);
    }
    await mapConcurrent([...balancers], 3, async (LoadBalancerArn) => {
      const listeners = await pages(async (Marker) => {
        const d = await client.send(
          new DescribeListenersCommand({ LoadBalancerArn, Marker }),
          request,
        );
        return [d.Listeners, d.NextMarker];
      });
      for (const listener of listeners) {
        const record = (actions: Action[] | undefined, condition: string) => {
          for (const action of actions ?? []) {
            if (action.Type !== "forward") continue;
            for (const arn of [
              action.TargetGroupArn,
              ...(action.ForwardConfig?.TargetGroups ?? [])
                .filter((g) => g.Weight !== 0)
                .map((g) => g.TargetGroupArn),
            ]) {
              if (arn)
                routes
                  .get(arn)
                  ?.add([listener.Protocol, listener.Port, condition].filter(Boolean).join(" · "));
            }
          }
        };
        record(listener.DefaultActions, "Default");
        if (!listener.ListenerArn || !["HTTP", "HTTPS"].includes(listener.Protocol ?? "")) continue;
        const rules = await pages(async (Marker) => {
          const d = await client.send(
            new DescribeRulesCommand({ ListenerArn: listener.ListenerArn, Marker }),
            request,
          );
          return [d.Rules, d.NextMarker];
        });
        for (const rule of rules) {
          if (rule.IsDefault) continue;
          const conditions = (rule.Conditions ?? []).flatMap((c) => {
            if (c.Field === "host-header")
              return (c.HostHeaderConfig?.Values ?? c.Values ?? []).filter((v) =>
                /^[a-z0-9.*?-]{1,253}$/i.test(v),
              );
            if (c.Field === "path-pattern")
              return (c.PathPatternConfig?.Values ?? c.Values ?? []).filter((v) =>
                /^\/[a-z0-9._~/*?-]{0,128}$/i.test(v),
              );
            return [];
          });
          record(rule.Actions, conditions.join(" · ") || "Conditional");
        }
      }
    });
    return routes;
  });
}
