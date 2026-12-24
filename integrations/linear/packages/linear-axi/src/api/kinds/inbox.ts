// Inbox notifications. The public schema has no title, subtitle or priority of a notification,
// so these answer only when the old operations are gone, with the title and link of its subject.
import { accepts, text, type ReadHandler } from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, page, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import { mutate, type WriteHandler } from "#axi/api/writes.ts";
import { pageSize, typed } from "#axi/api/kinds/workspace.ts";

const FIELDS = `id type category createdAt updatedAt readAt archivedAt snoozedUntilAt
  ... on IssueNotification { issue { identifier title url } comment { url } }
  ... on ProjectNotification { project { name url } }
  ... on InitiativeNotification { initiative { name url } }`;

function notificationReply(notification: Row): Row {
  const issue = notification.issue ? row(notification.issue) : undefined;
  const comment = notification.comment ? row(notification.comment) : undefined;
  const owner = notification.project ?? notification.initiative;
  const subject = issue ?? (owner ? row(owner) : undefined);
  return {
    id: notification.id,
    type: notification.type,
    title: subject?.title ?? subject?.name ?? null,
    subtitle: null,
    url: comment?.url ?? subject?.url ?? null,
    category: notification.category,
    isPriority: null,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
    readAt: notification.readAt,
    archivedAt: notification.archivedAt,
    snoozedUntilAt: notification.snoozedUntilAt,
  };
}

const listNotifications: ReadHandler = async (api, input) => {
  if (!accepts(input, ["limit", "cursor", "unreadOnly"]) || !typed(input, [], ["unreadOnly"]))
    return undefined;
  const data = await api.read(
    `query LinearInbox($first: Int!, $after: String, $unreadOnly: Boolean) {
      inboxNotifications(first: $first, after: $after, unreadOnly: $unreadOnly) { nodes { ${FIELDS} } ${PAGE_INFO} }
    }`,
    { first: pageSize(input), after: input.cursor, unreadOnly: input.unreadOnly === true },
  );
  return page(
    data.inboxNotifications,
    "notifications",
    nodes(data.inboxNotifications).map(notificationReply),
  );
};

const markNotification: WriteHandler = async ({ api }, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id", "read", "snoozedUntilAt"]) || !typed(input, [], ["read"]) || !id)
    return undefined;
  const data: Row = {};
  if (input.read !== undefined) data.readAt = input.read ? new Date().toISOString() : null;
  if (input.snoozedUntilAt !== undefined) data.snoozedUntilAt = input.snoozedUntilAt;
  if (!Object.keys(data).length) return undefined;
  const result = await mutate(
    api,
    "notificationUpdate",
    { id: ["String!", id], input: ["NotificationUpdateInput!", data] },
    `notification { ${FIELDS} }`,
  );
  return notificationReply(row(result.notification));
};

export const inbox: Kind = {
  lastResortReads: { get_notifications: listNotifications },
  lastResortWrites: { mark_notification: markNotification },
};
