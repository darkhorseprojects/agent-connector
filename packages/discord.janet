(import connector/discord :as host)

(defn context "Returns :message (inquiry message ID), :channel, :member and other Discord context fields." []
  (host/invoke {:type "context"}))

(defn list-messages "Lists messages; limit defaults to 20." [&opt limit before]
  (host/invoke {:type "listMessages" :limit limit :before before}))

(defn get-message "Returns a message with provenance." [id]
  (host/invoke {:type "getMessage" :message id}))

(defn receipt "Reads this request's committed create-message receipt. operation is the original operation-identity string. Returns {:state \"done\" :value {:id string}} or {:state \"unknown\"}. \"unknown\" does not prove non-delivery." [operation]
  (host/receipt operation))

(defn create-message "Sends text to the current channel." [text]
  (host/invoke {:type "createMessage" :content text}))

(defn edit-message "Edits an owned message." [id text]
  (host/invoke {:type "editMessage" :message id :content text}))

(defn delete-message "Deletes an owned message." [id]
  (host/invoke {:type "deleteMessage" :message id}))

(defn add-reaction "Reacts to the inquiry or an owned message." [id emoji]
  (host/invoke {:type "addReaction" :message id :emoji emoji}))

(defn remove-reaction "Removes this bot's reaction." [id emoji]
  (host/invoke {:type "removeReaction" :message id :emoji emoji}))
