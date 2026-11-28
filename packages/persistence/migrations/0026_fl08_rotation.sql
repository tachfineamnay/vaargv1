-- An authorized token rotation may move one verified session's cart link.
-- Children follow only that same-store composite key; no arbitrary association.
ALTER TABLE cart_operations DROP CONSTRAINT cart_operations_store_id_session_id_cart_link_id_fkey;
ALTER TABLE cart_operations ADD CONSTRAINT cart_operations_store_id_session_id_cart_link_id_fkey
  FOREIGN KEY (store_id,session_id,cart_link_id) REFERENCES cart_links(store_id,session_id,cart_link_id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE checkout_attempts DROP CONSTRAINT checkout_attempts_store_id_session_id_cart_link_id_fkey;
ALTER TABLE checkout_attempts ADD CONSTRAINT checkout_attempts_store_id_session_id_cart_link_id_fkey
  FOREIGN KEY (store_id,session_id,cart_link_id) REFERENCES cart_links(store_id,session_id,cart_link_id) ON UPDATE CASCADE ON DELETE CASCADE;
