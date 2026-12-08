"""在 Steer 管理 API 创建引擎并领取一次性接入码。登录会话只保存在内存。"""
import getpass
import json
import os
import ssl
import uuid
from http.cookies import SimpleCookie
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler, HTTPSHandler


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def create(origin, username, password, name):
    address = urlsplit(origin)
    local = address.hostname in ('127.0.0.1', 'localhost', '::1')
    if (address.scheme != 'https' and not (local and address.scheme == 'http')
            or not address.hostname or address.username or address.password
            or address.path or address.query or address.fragment):
        raise ValueError('请填写管理台 HTTPS 源地址，本机回环地址也可以使用 HTTP')
    trust = ssl.create_default_context()
    if os.environ.get('NODE_EXTRA_CA_CERTS'):
        trust.load_verify_locations(os.environ['NODE_EXTRA_CA_CERTS'])
    http = build_opener(NoRedirect(), HTTPSHandler(context=trust))
    headers = {'Origin': origin, 'Content-Type': 'application/json', 'X-Axis-Tenant': 'steer'}

    def post(path, data):
        request = Request(origin + '/axis/api/v1/' + path, headers=headers, data=json.dumps(data).encode())
        return http.open(request, timeout=20)

    with post('auth/login', {'username': username, 'password': password}) as response:
        session = json.load(response)
        cookies = SimpleCookie()
        for raw in response.headers.get_all('Set-Cookie', []):
            cookies.load(raw)
    headers['Cookie'] = '; '.join(key + '=' + value.coded_value for key, value in cookies.items())
    headers['X-CSRF-Token'] = session['csrf']
    with post('steer/engines', {'name': name, 'requestId': str(uuid.uuid4())}) as response:
        engine = json.load(response)
    print('已新建引擎 ' + engine['name'] + '（' + engine['engineId'] + '）')
    with post('steer/engines/' + engine['engineId'] + '/enrollment-codes',
              {'requestId': str(uuid.uuid4())}) as response:
        ticket = json.load(response)
    print('一次性接入码：' + ticket['code'])


if __name__ == '__main__':
    try:
        create(input('Steer 管理台地址: ').strip().rstrip('/'), input('管理账号: ').strip(),
               getpass.getpass('管理密码（隐藏）: '), input('新引擎名称: ').strip())
    except HTTPError as exc:
        raise SystemExit('Steer 拒绝请求，HTTP ' + str(exc.code)) from None
    except (URLError, ValueError, KeyError) as exc:
        raise SystemExit('创建引擎失败：' + str(exc)) from None
