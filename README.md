# duotail-mailhog-ui
A front end inbox loading data through mailhog APIs  

## MailHog storage

Duotail works only with MailHog's memory storage, which is MailHog's default. Maildir and MongoDB storage are not supported. MailHog's API behaves differently in those modes, and Duotail would show wrong pages, search results and received times.

Run MailHog without the `-storage` flag or the `MH_STORAGE` setting, or with `-storage=memory`.

Duotail has no storage setting. If `MAILHOG_STORAGE` is set, Duotail refuses to start; remove it.
