-- CMD-02: a saved address and a saved recipient keep their map pin, so an edit in the book may write it. INSERT (location) is granted
-- since 0016; only UPDATE was missing (0014 RV-21). The owner and the zone still never move.

grant update (location) on core.addresses to fastgo_app;
