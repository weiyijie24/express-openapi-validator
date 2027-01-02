import * as express from 'express';
import * as request from 'supertest';
import { middleware } from '../src';

const responses = { '200': { description: 'ok' } };
const server = { url: '/api/{a}', variables: { a: { default: 'v1' } } };
const ping = { '/ping': { get: { responses } } };

for (const openapi of ['3.0.3', '3.1.0']) {
  describe(`Server routing (OpenAPI ${openapi})`, () => {
    function setup(paths, mount?: string, servers: any[] = [server]) {
      const app = express();
      app.enable('case sensitive routing');
      app.use(
        mount || '/',
        middleware({
          apiSpec: {
            openapi,
            info: { title: 'routing', version: '1' },
            servers,
            paths,
          } as any,
          operationHandlers:
            mount === undefined
              ? false
              : {
                  basePath: '.',
                  resolver: (_, route, doc) => (req, res) =>
                    res.json({
                      id: doc.paths[
                        route.openApiRoute.slice(route.basePath.length)
                      ].get.operationId,
                      params: req.openapi.pathParams,
                      express: req.params,
                    }),
                },
        }),
      );
      app.use((err, _req, res, _next) =>
        res.status(err.status || 500).json({ message: err.message }),
      );
      return app;
    }

    it('dispatches repeated mounted requests for static and enumerated servers', async () => {
      for (const servers of [
        [{ url: '/api/v1' }, { url: '/api/v2' }],
        [{ url: '/api/{a}', variables: { a: { default: 'v1', enum: ['v1', 'v2'] } } }],
      ]) {
        const app = setup(ping, '/api', servers);
        for (const version of ['v1', 'v2', 'v1']) {
          await request(app)
            .get(`/api/${version}/ping`)
            .expect(200, { params: {}, express: {} });
        }
      }
    });

    it('keeps empty segments distinct after stripping a mount', async () => {
      const paths = {
        '/store/ping': { get: { operationId: 'single', responses } },
        '/store//ping': { get: { operationId: 'double', responses } },
      };
      // Express 4 consumes one slash itself when mounted directly before //.
      const mounts = ['/api/v1'];
      if (require('express/package.json').version.startsWith('5.'))
        mounts.push('/api/v1/store');
      for (const mount of mounts) {
        const app = setup(paths, mount);
        await request(app)
          .get('/api/v1/store/ping')
          .expect(200, { id: 'single', params: {}, express: {} });
        await request(app)
          .get('/api/v1/store//ping')
          .expect(200, { id: 'double', params: {}, express: {} });
      }
    });

    function parameter(type: string) {
      return { name: 'a', in: 'path', required: true, schema: { type } };
    }

    it('leaves unrelated Express parameters alone', async () => {
      const app = setup({
        ...ping,
        '/pets/{a}': { get: { parameters: [parameter('string')], responses } },
      });
      app.get('/api/v1/:a', (req, res) => {
        res.json(req.params);
      });
      await request(app).get('/api/v1/ping').expect(200, { a: 'ping' });
    });

    it('validates and coerces only the operation capture with the same name', async () => {
      for (const mount of ['', '/api/v1']) {
        const app = setup(
          {
            ...ping,
            '/pets/{a}': {
              get: { parameters: [parameter('integer')], responses },
            },
          },
          mount,
        );
        await request(app)
          .get('/api/v1/pets/42')
          .expect(200, { params: { a: 42 }, express: { a: 42 } });
        await request(app).get('/api/v1/pets/no').expect(400);
        await request(app)
          .get('/api/v1/ping')
          .expect(200, { params: {}, express: {} });
      }
    });

    it('keeps server variables out of generated handler params', async () => {
      for (const mount of ['', '/api']) {
        const app = setup(ping, mount, [
          { url: '/api/{123}', variables: { '123': { default: 'v1' } } },
        ]);
        await request(app)
          .get('/api/v1/ping')
          .expect(200, { params: {}, express: {} });
      }
    });

    it('preserves same-name parent mount parameters', async () => {
      for (const name of ['a', '__eovServer_a']) {
        const app = setup(ping, '/:' + name);
        await request(app)
          .get('/api/v1/ping')
          .expect(200, { params: {}, express: { [name]: 'api' } });
      }
    });

    it('allows server variable names inherited from Object.prototype', async () => {
      const app = setup(ping, '', [
        {
          url: '/api/{constructor}',
          variables: { constructor: { default: 'v1' } },
        },
      ]);
      await request(app)
        .get('/api/v1/ping')
        .expect(200, { params: {}, express: {} });
    });

    it('prefers a concrete operation to a parameter on an overlapping server', async () => {
      const app = setup(
        {
          ...ping,
          '/{id}/ping': {
            get: {
              parameters: [{ ...parameter('integer'), name: 'id' }],
              responses,
            },
          },
        },
        '',
        [
          { url: '/api' },
          { url: '/api/{z}', variables: { z: { default: 'v1' } } },
        ],
      );
      await request(app)
        .get('/api/v1/ping')
        .expect(200, { params: {}, express: {} });
    });

    it('binds raw and suffixed wildcards independently of a same-name server variable', async () => {
      const app = setup({
        '/files/*a.json': {
          get: { parameters: [parameter('string')], responses },
        },
        '/nested/{a}*': {
          get: { parameters: [parameter('string')], responses },
        },
      });
      app.use((req: any, res) => {
        res.json(req.openapi.pathParams);
      });
      await request(app)
        .get('/api/v1/files/x/y.json')
        .expect(200, { a: 'x/y' });
      await request(app).get('/api/v1/nested/x/y').expect(200, { a: 'x/y' });
    });

    it('requires a slash after an undocumented server prefix', async () => {
      const app = setup(ping, undefined, [server, { url: '/fixed' }]);
      app.use((req, res) => {
        res.json({ matched: !!(req as any).openapi });
      });
      for (const prefix of ['/fixed', '/api/v1']) {
        await request(app).get(prefix).expect(200, { matched: false });
        await request(app)
          .get(prefix + '/')
          .expect(404, { message: 'not found' });
        await request(app)
          .get(prefix + '/missing')
          .expect(404, { message: 'not found' });
        await request(app)
          .get(prefix + '/ping')
          .expect(200, { matched: true });
      }
      await request(app).get('/API/v1/missing').expect(200, { matched: false });
    });

    it('matches a documented root before checking the prefix', async () => {
      for (const url of ['/', '/api/{a}']) {
        const app = setup({ '/': { get: { responses } } }, '', [
          { ...server, url },
        ]);
        await request(app)
          .get(url.replace('{a}', 'v1') + (url === '/' ? '' : '/'))
          .expect(200, { params: {}, express: {} });
      }
    });
  });
}
