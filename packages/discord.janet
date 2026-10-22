(import ./process)

(each [name operation fields doc]
  [["context" "context" [] "(discord/context) — Current principal and channel."]
   ["list-messages" "listMessages" [:limit :before] "(discord/list-messages limit before) — Recent channel messages; before may be nil."]
   ["get-message" "getMessage" [:message] "(discord/get-message id) — Read a message in the current channel."]
   ["create-message" "createMessage" [:content] "(discord/create-message text) — Send text to the current channel."]
   ["edit-message" "editMessage" [:message :content] "(discord/edit-message id text) — Edit a message created by this request."]
   ["delete-message" "deleteMessage" [:message] "(discord/delete-message id) — Delete a message created by this request."]
   ["add-reaction" "addReaction" [:message :emoji] "(discord/add-reaction id emoji) — React to the inquiry or an owned message."]
   ["remove-reaction" "removeReaction" [:message :emoji] "(discord/remove-reaction id emoji) — Remove this bot's reaction."]]
  (put (curenv) (symbol name)
       @{:doc doc :value (fn [& args]
                           (assert (= (length fields) (length args)) "invalid capability arity")
                           (process/spawn (table :type operation ;(interleave fields args))))}))
