(import ./process)

(defn context
  "(discord/context) — Current principal and channel."
  []
  (process/spawn {:type "context"}))

(defn list-messages
  "(discord/list-messages limit before) — Recent channel messages; before may be nil."
  [limit before]
  (process/spawn (merge {:type "listMessages" :limit limit} (if before {:before before} {}))))

(defn get-message
  "(discord/get-message id) — Read a message in the current channel."
  [id]
  (process/spawn {:type "getMessage" :message id}))

(defn create-message
  "(discord/create-message text) — Send text to the current channel."
  [text]
  (process/spawn {:type "createMessage" :content text}))

(defn edit-message
  "(discord/edit-message id text) — Edit a message created by this request."
  [id text]
  (process/spawn {:type "editMessage" :message id :content text}))

(defn delete-message
  "(discord/delete-message id) — Delete a message created by this request."
  [id]
  (process/spawn {:type "deleteMessage" :message id}))

(defn add-reaction
  "(discord/add-reaction id emoji) — React to the inquiry or an owned message."
  [id emoji]
  (process/spawn {:type "addReaction" :message id :emoji emoji}))

(defn remove-reaction
  "(discord/remove-reaction id emoji) — Remove this bot's reaction."
  [id emoji]
  (process/spawn {:type "removeReaction" :message id :emoji emoji}))
