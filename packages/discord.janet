(import connector/discord :as host)

(defn context "(discord/context) returns :message (inquiry message ID), :channel, :member and other Discord context fields." []
  (host/invoke {:type "context"}))

(defn list-messages "(discord/list-messages &opt limit before) lists messages; limit defaults to 20." [&opt limit before]
  (host/invoke {:type "listMessages" :limit limit :before before}))

(defn get-message "(discord/get-message id) returns a message with provenance." [id]
  (host/invoke {:type "getMessage" :message id}))

(defn receipt "(discord/receipt operation) reads this request's committed delivery receipt for an original operation identity." [operation]
  (host/receipt operation))

(defn create-message "(discord/create-message text) sends text to the current channel." [text]
  (host/invoke {:type "createMessage" :content text}))

(defn edit-message "(discord/edit-message id text) edits an owned message." [id text]
  (host/invoke {:type "editMessage" :message id :content text}))

(defn delete-message "(discord/delete-message id) deletes an owned message." [id]
  (host/invoke {:type "deleteMessage" :message id}))

(defn add-reaction "(discord/add-reaction id emoji) reacts to the inquiry or an owned message." [id emoji]
  (host/invoke {:type "addReaction" :message id :emoji emoji}))

(defn remove-reaction "(discord/remove-reaction id emoji) removes this bot's reaction." [id emoji]
  (host/invoke {:type "removeReaction" :message id :emoji emoji}))
