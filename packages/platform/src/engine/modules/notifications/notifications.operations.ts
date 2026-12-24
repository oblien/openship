import type { NotificationDependencies } from "../../../notifications";
import * as service from "./notifications.service";

export const notificationsDependencies: NotificationDependencies = {
  collection: {
    categories: service.listCategories,
    listChannels: service.listChannels,
    createChannel: service.createChannel,
    listSubscriptions: service.listSubscriptions,
    upsertSubscription: service.upsertSubscription,
    listDefaults: service.listDefaults,
    upsertDefault: service.upsertDefault,
    listDeliveries: service.listDeliveries,
    unseenCount: service.unseenCount,
  },
  resources: {
    updateChannel: service.updateChannel,
    testChannel: service.testChannel,
    authorizeX: service.authorizeXChannel,
    removeChannel: service.deleteChannel,
    removeSubscription: service.deleteSubscription,
    markSeen: service.markSeen,
  },
};
