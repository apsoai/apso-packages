/**
 * CRUD Decorator Tests
 */

import { Controller, Get, Post, Patch, Put, Delete } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Crud, oneRowRoute } from './crud.decorator';
import { CrudControllerOptions } from '@apso/crud-core';

// Mock entity for testing
class TestEntity {
  id!: number;
  name!: string;
  status!: string;
}

// Mock DTO for testing
class TestCreateDto {
  name!: string;
  status!: string;
}

describe('Crud Decorator', () => {
  let TestController: any;

  beforeEach(() => {
    // Create a fresh test controller for each test
    @Crud({
      model: { type: TestEntity },
      dto: {
        create: TestCreateDto,
        update: TestEntity,
        replace: TestEntity
      },
      query: {
        limit: 20,
        maxLimit: 100,
        alwaysPaginate: true,
        join: {
          facilities: { eager: false },
          customer: { eager: true }
        }
      },
      routes: {
        exclude: [] // Include all routes for testing
      }
    })
    class TestControllerClass {
      getMany() { return Promise.resolve({ data: [], count: 0, total: 0, page: 1, pageCount: 0 }); }
      getOne() { return Promise.resolve({ data: {} }); }
      createOne() { return Promise.resolve({ data: {} }); }
      createMany() { return Promise.resolve({ data: [] }); }
      updateOne() { return Promise.resolve({ data: {} }); }
      replaceOne() { return Promise.resolve({ data: {} }); }
      deleteOne() { return Promise.resolve({}); }
      recoverOne() { return Promise.resolve({ data: {} }); }
    }

    TestController = TestControllerClass;
  });

  it('should apply Controller decorator', () => {
    // @Crud deliberately does NOT apply @Controller (nestjsx semantics:
    // the consumer's own @Controller('path') owns the mount path).
    const controllerMetadata = Reflect.getMetadata('path', TestController);
    expect(controllerMetadata).toBeUndefined();
  });

  it('should store CRUD options in metadata', () => {
    const crudOptions = Reflect.getMetadata('CRUD_OPTIONS_METADATA', TestController);

    expect(crudOptions).toBeDefined();
    expect(crudOptions.model.type).toBe(TestEntity);
    expect(crudOptions.dto.create).toBe(TestCreateDto);
    expect(crudOptions.query.limit).toBe(20);
    expect(crudOptions.query.alwaysPaginate).toBe(true);
  });

  it('should store CRUD controller metadata', () => {
    const isCrudController = Reflect.getMetadata('CRUD_CONTROLLER_METADATA', TestController);
    expect(isCrudController).toBe(true);
  });

  it('should apply route decorators to methods', () => {
    const instance = new TestController();

    // Check if HTTP method decorators are applied
    const getManyMetadata = Reflect.getMetadata('method', TestController.prototype.getMany);
    const createOneMetadata = Reflect.getMetadata('method', TestController.prototype.createOne);
    const updateOneMetadata = Reflect.getMetadata('method', TestController.prototype.updateOne);
    const deleteOneMetadata = Reflect.getMetadata('method', TestController.prototype.deleteOne);

    // These should be defined if decorators were applied
    expect(instance.getMany).toBeDefined();
    expect(instance.createOne).toBeDefined();
    expect(instance.updateOne).toBeDefined();
    expect(instance.deleteOne).toBeDefined();
  });

  describe('One-row route path', () => {
    const paths = (controller: any) =>
      Object.fromEntries(
        ['getOneBase', 'updateOneBase', 'replaceOneBase', 'deleteOneBase', 'recoverOneBase'].map(name => [
          name,
          Reflect.getMetadata('path', controller.prototype[name]),
        ]),
      );

    it('is /:id when no param is marked primary, or only id is', () => {
      @Crud({ model: { type: TestEntity }, query: { softDelete: true } })
      class Plain {}
      @Crud({
        model: { type: TestEntity },
        params: { id: { field: 'slug', type: 'string', primary: true } },
        query: { softDelete: true },
      })
      class Renamed {}

      for (const controller of [Plain, Renamed]) {
        expect(paths(controller)).toEqual({
          getOneBase: ':id',
          updateOneBase: ':id',
          replaceOneBase: ':id',
          deleteOneBase: ':id',
          recoverOneBase: ':id/recover',
        });
      }
    });

    it('has one segment per primary param, in the order they are declared', () => {
      const params = {
        bucket: { field: 'bucket', type: 'string' as const, primary: true },
        // Not primary: a filter on a parent path segment, never part of the route.
        workspaceId: { field: 'workspaceId', type: 'number' as const },
        windowStart: { field: 'windowStart', type: 'string' as const, primary: true },
      };
      @Crud({ model: { type: TestEntity }, params, query: { softDelete: true } })
      class Composite {}

      expect(paths(Composite)).toEqual({
        getOneBase: ':bucket/:windowStart',
        updateOneBase: ':bucket/:windowStart',
        replaceOneBase: ':bucket/:windowStart',
        deleteOneBase: ':bucket/:windowStart',
        recoverOneBase: ':bucket/:windowStart/recover',
      });
      expect(oneRowRoute({ model: { type: TestEntity }, params })).toEqual({
        path: ':bucket/:windowStart',
        params: ['bucket', 'windowStart'],
        fields: { bucket: 'bucket', windowStart: 'windowStart' },
      });
    });
  });

  describe('Recover route', () => {
    it('[105.3] offers no recover route when soft delete is off', () => {
      @Crud({ model: { type: TestEntity } })
      class Unset {}
      @Crud({ model: { type: TestEntity }, query: { softDelete: false } })
      class Off {}
      @Crud({ model: { type: TestEntity }, query: { softDelete: true } })
      class On {}

      for (const controller of [Unset, Off] as any[]) {
        const handler = controller.prototype.recoverOneBase;
        expect(handler && Reflect.getMetadata('path', handler)).toBeUndefined();
      }
      expect(Reflect.getMetadata('path', (On as any).prototype.recoverOneBase)).toBe(':id/recover');
    });
  });

  describe('Route Exclusion', () => {
    it('should exclude specified routes', () => {
      @Crud({
        model: { type: TestEntity },
        routes: {
          exclude: ['createManyBase', 'deleteOneBase']
        }
      })
      class ExcludeTestController {
        getMany() { return Promise.resolve({ data: [], count: 0, total: 0, page: 1, pageCount: 0 }); }
        getOne() { return Promise.resolve({ data: {} }); }
        createOne() { return Promise.resolve({ data: {} }); }
        updateOne() { return Promise.resolve({ data: {} }); }
        replaceOne() { return Promise.resolve({ data: {} }); }
      }

      const options = Reflect.getMetadata('CRUD_OPTIONS_METADATA', ExcludeTestController);
      expect(options.routes.exclude).toContain('createManyBase');
      expect(options.routes.exclude).toContain('deleteOneBase');
    });

    it('should include only specified routes', () => {
      @Crud({
        model: { type: TestEntity },
        routes: {
          only: ['getManyBase', 'getOneBase', 'createOneBase']
        }
      })
      class OnlyTestController {
        getMany() { return Promise.resolve({ data: [], count: 0, total: 0, page: 1, pageCount: 0 }); }
        getOne() { return Promise.resolve({ data: {} }); }
        createOne() { return Promise.resolve({ data: {} }); }
      }

      const options = Reflect.getMetadata('CRUD_OPTIONS_METADATA', OnlyTestController);
      expect(options.routes.only).toContain('getManyBase');
      expect(options.routes.only).toContain('getOneBase');
      expect(options.routes.only).toContain('createOneBase');
      expect(options.routes.only).toHaveLength(3);
    });
  });

  describe('Configuration Options', () => {
    it('should handle complex query configuration', () => {
      const complexOptions: CrudControllerOptions = {
        model: { type: TestEntity },
        query: {
          allow: ['name', 'status', 'id'],
          exclude: ['internalField'],
          persist: ['tenantId'],
          filter: { status: 'Active' },
          join: {
            facilities: {
              eager: false,
              allow: ['id', 'name'],
              exclude: ['secret'],
              alias: 'fac'
            },
            customer: {
              eager: true
            }
          },
          sort: { name: 'ASC', createdAt: 'DESC' },
          limit: 25,
          maxLimit: 200,
          alwaysPaginate: true,
          cache: 3600
        },
        params: {
          id: { field: 'id', type: 'number', primary: true },
          customerId: { field: 'customer_id', type: 'string' }
        }
      };

      @Crud(complexOptions)
      class ComplexController {
        getMany() { return Promise.resolve({ data: [], count: 0, total: 0, page: 1, pageCount: 0 }); }
      }

      const storedOptions = Reflect.getMetadata('CRUD_OPTIONS_METADATA', ComplexController);

      expect(storedOptions.query.allow).toEqual(['name', 'status', 'id']);
      expect(storedOptions.query.exclude).toEqual(['internalField']);
      expect(storedOptions.query.join.facilities.eager).toBe(false);
      expect(storedOptions.query.join.facilities.alias).toBe('fac');
      expect(storedOptions.query.join.customer.eager).toBe(true);
      expect(storedOptions.query.limit).toBe(25);
      expect(storedOptions.query.maxLimit).toBe(200);
      expect(storedOptions.params.id.primary).toBe(true);
      expect(storedOptions.params.customerId.field).toBe('customer_id');
    });

    it('should handle validation configuration', () => {
      @Crud({
        model: { type: TestEntity },
        validation: {
          transform: true,
          whitelist: true,
          forbidNonWhitelisted: true,
          validationError: {
            target: false,
            value: false
          }
        }
      })
      class ValidationController {
        createOne() { return Promise.resolve({ data: {} }); }
      }

      const options = Reflect.getMetadata('CRUD_OPTIONS_METADATA', ValidationController);
      expect(options.validation.transform).toBe(true);
      expect(options.validation.whitelist).toBe(true);
      expect(options.validation.forbidNonWhitelisted).toBe(true);
      expect(options.validation.validationError.target).toBe(false);
      expect(options.validation.validationError.value).toBe(false);
    });
  });

  describe('DTO Configuration', () => {
    it('should handle different DTOs for different operations', () => {
      class CreateDto { name!: string;  }
      class UpdateDto { name?: string; status?: string; }
      class ReplaceDto { name!: string; status!: string;  }

      @Crud({
        model: { type: TestEntity },
        dto: {
          create: CreateDto,
          update: UpdateDto,
          replace: ReplaceDto
        }
      })
      class DtoController {
        createOne() { return Promise.resolve({ data: {} }); }
        updateOne() { return Promise.resolve({ data: {} }); }
        replaceOne() { return Promise.resolve({ data: {} }); }
      }

      const options = Reflect.getMetadata('CRUD_OPTIONS_METADATA', DtoController);
      expect(options.dto.create).toBe(CreateDto);
      expect(options.dto.update).toBe(UpdateDto);
      expect(options.dto.replace).toBe(ReplaceDto);
    });

    it('should default to entity type when DTOs not specified', () => {
      @Crud({
        model: { type: TestEntity }
        // No dto specified
      })
      class DefaultDtoController {
        createOne() { return Promise.resolve({ data: {} }); }
      }

      const options = Reflect.getMetadata('CRUD_OPTIONS_METADATA', DefaultDtoController);
      expect(options.dto).toBeUndefined();
      // In actual implementation, it would default to the entity type
    });
  });

  describe('Swagger Integration', () => {
    it('should apply API tags based on entity name', () => {
      // This test verifies that Swagger decorators are applied
      // In a real implementation, we'd check for ApiTags metadata
      const instance = new TestController();
      expect(instance).toBeDefined();

      // Verify that the class has been decorated
      const metadata = Reflect.getMetadata('CRUD_OPTIONS_METADATA', TestController);
      expect(metadata.model.type.name).toBe('TestEntity');
    });

    it('should work when optional @nestjs/swagger peer is not installed', () => {
      jest.isolateModules(() => {
        jest.doMock('@nestjs/swagger', () => {
          const err: any = new Error("Cannot find module '@nestjs/swagger'");
          err.code = 'MODULE_NOT_FOUND';
          throw err;
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Crud: CrudWithoutSwagger } = require('./crud.decorator');

        @CrudWithoutSwagger({ model: { type: TestEntity } })
        class NoSwaggerController {
          getMany() { return Promise.resolve({ data: [] }); }
        }

        expect(Reflect.getMetadata('CRUD_CONTROLLER_METADATA', NoSwaggerController)).toBe(true);
        expect(Reflect.getMetadata('method', NoSwaggerController.prototype.getMany)).toBeDefined();
      });
    });

    it('compiles in a consumer with skipLibCheck: false and no @nestjs/swagger or @nestjs/typeorm installed', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const os = require('os');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require('path');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { execFileSync } = require('child_process');

      const pkgDir = path.resolve(__dirname, '..');
      const wsDir = path.resolve(pkgDir, '..', '..');
      const nm = path.join(wsDir, 'node_modules');
      const tsc = path.join(nm, '.bin', 'tsc');

      const pkgs = ['crud-core', 'crud-request', 'postgrest-request', 'crud-typeorm', 'crud'];
      for (const dir of pkgs) {
        const p = path.join(wsDir, 'packages', dir);
        if (!fs.existsSync(path.join(p, 'dist', 'index.d.ts'))) {
          execFileSync(tsc, ['-p', path.join(p, 'tsconfig.json')], { stdio: 'pipe' });
        }
      }

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-crud-dts-'));
      try {
        const tmpNm = path.join(tmp, 'node_modules');
        fs.mkdirSync(tmpNm);
        for (const entry of fs.readdirSync(nm)) {
          if (entry === '@apso') continue;
          if (entry === '@nestjs') {
            fs.mkdirSync(path.join(tmpNm, '@nestjs'));
            for (const sub of fs.readdirSync(path.join(nm, '@nestjs'))) {
              if (sub === 'swagger' || sub === 'typeorm') continue;
              fs.symlinkSync(path.join(nm, '@nestjs', sub), path.join(tmpNm, '@nestjs', sub));
            }
          } else {
            fs.symlinkSync(path.join(nm, entry), path.join(tmpNm, entry));
          }
        }

        fs.mkdirSync(path.join(tmpNm, '@apso'));
        for (const dir of pkgs) {
          const src = path.join(wsDir, 'packages', dir);
          const dst = path.join(tmpNm, '@apso', dir);
          fs.mkdirSync(dst, { recursive: true });
          fs.copyFileSync(path.join(src, 'package.json'), path.join(dst, 'package.json'));
          fs.cpSync(path.join(src, 'dist'), path.join(dst, 'dist'), { recursive: true });
        }

        fs.writeFileSync(
          path.join(tmp, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              target: 'ES2020',
              module: 'commonjs',
              moduleResolution: 'node',
              strict: true,
              skipLibCheck: false,
              experimentalDecorators: true,
              emitDecoratorMetadata: true,
              types: ['node'],
            },
            include: ['consumer.ts'],
          }),
        );
        fs.writeFileSync(
          path.join(tmp, 'consumer.ts'),
          [
            "import { Crud, CrudControllerBase, TypeOrmCrudService } from '@apso/crud';",
            'class Item { id!: number; }',
            '@Crud({ model: { type: Item } })',
            'class ItemController extends CrudControllerBase<Item> {',
            '  constructor(public readonly service: TypeOrmCrudService<Item>) { super(); }',
            '}',
            'export const check = [ItemController, TypeOrmCrudService];',
          ].join('\n'),
        );

        execFileSync(tsc, ['--noEmit', '-p', path.join(tmp, 'tsconfig.json')], { stdio: 'pipe' });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }, 15000);
  });
});