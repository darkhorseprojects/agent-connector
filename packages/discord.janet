(import ./process)

(defn context
  "(discord/context) — Current principal and channel."
  [config]
  (process/spawn {:type "context"} config))

(defn list-messages
  "(discord/list-messages limit before) — Recent channel messages; before may be nil."
  [limit before config]
  (process/spawn (merge {:type "listMessages" :limit limit} (if before {:before before} {})) config))

(defn get-message
  "(discord/get-message id) — Read a message in the current channel."
  [id config]
  (process/spawn {:type "getMessage" :message id} config))

(defn create-message
  "(discord/create-message text) — Send text to the current channel."
  [text config]
  (process/spawn {:type "createMessage" :content text} config))

(defn edit-message
  "(discord/edit-message id text) — Edit a message created by this request."
  [id text config]
  (process/spawn {:type "editMessage" :message id :content text} config))

(defn delete-message
  "(discord/delete-message id) — Delete a message created by this request."
  [id config]
  (process/spawn {:type "deleteMessage" :message id} config))

(defn add-reaction
  "(discord/add-reaction id emoji) — React to the inquiry or an owned message."
  [id emoji config]
  (process/spawn {:type "addReaction" :message id :emoji emoji} config))

(defn remove-reaction
  "(discord/remove-reaction id emoji) — Remove this bot's reaction."
  [id emoji config]
  (process/spawn {:type "removeReaction" :message id :emoji emoji} config))
