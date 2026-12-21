Local credentials were refreshed outside this session (the operator ran a login command, or a CLI refreshed its token):
{% for login in logins %}
- {{ login }}
{% endfor %}
