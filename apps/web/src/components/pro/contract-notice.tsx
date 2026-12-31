import type { ReactNode } from "react";
import { Alert } from "@fastgo/ui";

/** R104: said on a merchant page while the contract of the company is not approved. */
export function ContractNotice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Alert>
      <div className="flex min-w-0 flex-col gap-1">
        <b>{title}</b>
        <span>{children}</span>
      </div>
    </Alert>
  );
}
