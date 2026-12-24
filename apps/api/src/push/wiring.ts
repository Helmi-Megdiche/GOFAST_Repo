import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { PushController, PushDeviceController } from "./push.controller.ts";
import { PushRepo } from "./push.repo.ts";
import { PushService } from "./push.service.ts";

/** What FE-13 adds to the HTTP app. Without a public key push is off: the settings say so and no browser is stored. */
export function pushOptions(deps: {
  db: Db;
  publicKey?: string;
  /** APP-04: the FCM settings are given. */
  app?: boolean;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [PushController, PushDeviceController],
    providers: [
      {
        provide: PushService,
        useValue: new PushService({
          port: new PushRepo(deps.db),
          publicKey: deps.publicKey,
          app: deps.app,
          now: deps.now,
        }),
      },
    ],
  };
}
