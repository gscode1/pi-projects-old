-- D287: the coordinator asks the operator in chat (`reply(kind=question)`), not with a card. `requests.asked_msg_id` is
-- the question that covers an open request until the operator's next message (it replaces `card_id`, which stays so
-- old rows read). `tickets.asked_msg_id` is the question that restarted the thread's wait expiry for that ticket: once
-- per ticket, so a T18 card still follows if the operator does not answer.
ALTER TABLE requests ADD COLUMN asked_msg_id TEXT REFERENCES messages(id);
ALTER TABLE tickets ADD COLUMN asked_msg_id TEXT REFERENCES messages(id);
