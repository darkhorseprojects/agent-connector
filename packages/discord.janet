(import ./capability)

(each [name operation fields help]
  [["context" "context" [] "(discord/context) returns the current Discord context."]
   ["list-messages" "listMessages" [:limit :before] "(discord/list-messages limit before) lists full messages with presentation provenance; limit is 1–100 (nil selects 20)."]
   ["get-message" "getMessage" [:message] "(discord/get-message id) returns a full message with provenance."]
   ["create-message" "createMessage" [:content] "(discord/create-message text) sends text to the current channel."]
   ["mention-peer" "mentionPeer" [:peer :content] "(discord/mention-peer peer text) deliberately mentions one configured peer in the current channel."]
   ["edit-message" "editMessage" [:message :content] "(discord/edit-message id text) edits a message created by this request."]
   ["delete-message" "deleteMessage" [:message] "(discord/delete-message id) deletes a message created by this request."]
   ["add-reaction" "addReaction" [:message :emoji] "(discord/add-reaction id emoji) reacts to the inquiry or an owned message."]
   ["remove-reaction" "removeReaction" [:message :emoji] "(discord/remove-reaction id emoji) removes this bot's reaction."]]
  (put (curenv) (symbol name)
       @{:doc help :value (fn [& args]
                           (assert (= (length fields) (length args)) "invalid Discord capability arity")
                           (capability/invoke "discord" (table :type operation ;(interleave fields args))))}))
