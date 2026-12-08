import type { Step } from "../../web/cards.ts";

export const steps: Step[] = [{
  name: "accounts",
  surround({ branch }) {
    return { header: [{ label: "Accounts", href: "/apps/accounts/?branch=" + branch }] };
  },
}];
