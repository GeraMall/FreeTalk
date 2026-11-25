	@canonical_invite path_regexp canonical_invite (?i)^/join/[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}/?$
	handle @canonical_invite {
		rewrite * /join/index.html
		header Cache-Control "no-store"
		header Referrer-Policy "no-referrer"
		file_server
	}
