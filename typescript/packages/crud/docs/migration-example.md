# Migration example: `@nestjsx/crud` -> `@apso/crud`

Moved out of `src/` (illustrative code; interfaces used as values, never compiled).

> In `@apso/crud` `2.0.0`, PostgREST is the only query syntax and `getMany` always returns a bare JSON array with `Content-Range` headers. See [MIGRATION.md](./MIGRATION.md) and [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md).

```typescript
/**
 * Migration Example - TestCustomer Controller
 *
 * Shows a TestCustomer controller and service migrated from @nestjsx/crud
 * to @apso/crud 2.0.0. Controller and service wiring changes stay minimal;
 * HTTP read clients must use PostgREST query syntax (see POSTGREST_SYNTAX.md).
 */

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Crud, CrudController, CrudValidationGroups } from '@apso/crud';
import { TypeOrmCrudService } from '@apso/crud-typeorm';

// Existing entity (unchanged)
interface TestCustomer {
  id: number;
  created_at: Date;
  updated_at: Date;
  name: string;
  country: string;
  streetAddress1: string;
  streetAddress2: string;
  city: string;
  state: string;
  zipCode: string;
  phoneNumber: string;
  createdBy: string;
  status: string;
  facilities: any[];
}

// Existing create DTO (unchanged)
interface TestCustomerCreate {
  name: string;
  country: string;
  streetAddress1: string;
  streetAddress2: string;
  city: string;
  state: string;
  zipCode: string;
  phoneNumber?: string;
  createdBy?: string;
  status?: string;
}

/**
 * BEFORE (@nestjsx/crud):
 */
/*
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { TypeOrmCrudService } from '@nestjsx/crud-typeorm';
import { Repository } from 'typeorm';
import { TestCustomer } from './TestCustomer.entity';

@Injectable()
export class TestCustomerService extends TypeOrmCrudService<TestCustomer> {
  constructor(
    @InjectRepository(TestCustomer)
    private customerRepo: Repository<TestCustomer>,
  ) {
    super(customerRepo);
  }

  // Workaround for duplicate field selection
  getSelect(query: ParsedRequestParams, options: QueryOptions) {
    return [...new Set(super.getSelect(query, options))];
  }
}
*/

/**
 * AFTER (@apso/crud 2.0.0):
 */
@Injectable()
export class TestCustomerService extends TypeOrmCrudService<TestCustomer> {
  constructor(
    @InjectRepository(TestCustomer)
    private customerRepo: Repository<TestCustomer>,
  ) {
    super(customerRepo, {
      query: {
        limit: 5,
        maxLimit: 100
      }
    });
  }

  // Duplicate field selection is fixed in TypeOrmCrudService.
}

/**
 * BEFORE (@nestjsx/crud):
 */
/*
import { Controller } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBody } from '@nestjs/swagger';
import { Crud, CrudController, Override, ParsedRequest, CrudRequest } from '@nestjsx/crud';
import { TestCustomer } from './TestCustomer.entity';
import { TestCustomerCreate } from './TestCustomer.dto';
import { TestCustomerService } from './TestCustomer.service';

@Crud({
  model: { type: TestCustomer },
  dto: {
    create: TestCustomerCreate,
    update: TestCustomer,
    replace: TestCustomer,
  },
  query: {
    limit: 5,
    join: {
      customer: { eager: false },
      'customer.facilities': { eager: false },
    },
  },
})
@ApiTags('TestCustomer')
@Controller('TestCustomers')
export class TestCustomerController implements CrudController<TestCustomer> {
  constructor(public service: TestCustomerService) {}

  @Override()
  @ApiOperation({ summary: 'Get Many TestCustomers' })
  getManyBase(@ParsedRequest() req: CrudRequest) {
    return this.base.getManyBase(req);
  }

  @Override()
  @ApiOperation({ summary: 'Get One TestCustomer' })
  getOneBase(@ParsedRequest() req: CrudRequest) {
    return this.base.getOneBase(req);
  }
}
*/

/**
 * AFTER (@apso/crud 2.0.0):
 */
@Crud({
  model: { type: TestCustomer },
  dto: {
    create: TestCustomerCreate,
    update: TestCustomer,
    replace: TestCustomer,
  },
  query: {
    limit: 5,
    join: {
      customer: { eager: false },
      'customer.facilities': { eager: false },
    },
  },
})
export class TestCustomerController extends CrudController<TestCustomer> {
  constructor(public service: TestCustomerService) {
    super();
  }

  // Optional lifecycle hooks:
  protected async beforeGetMany(req: any): Promise<void> {
    console.log('About to fetch customers with filters:', req.parsed.filter);
  }

  protected async afterGetMany(req: any, result: TestCustomer[]): Promise<TestCustomer[]> {
    // getMany returns a bare JSON array in @apso/crud 2.0.0.
    console.log(`Retrieved ${result.length} customers`);
    return result;
  }
}

/**
 * MIGRATION SUMMARY:
 *
 * 1. Replace @nestjsx/crud and @nestjsx/crud-typeorm imports with @apso/crud and @apso/crud-typeorm.
 * 2. Replace @nestjsx/crud-request imports with @apso/crud-core (types) or @apso/postgrest-request (parser).
 * 3. Remove duplicate field selection workarounds from services.
 * 4. Update HTTP read callers to send PostgREST query syntax (for example ?select=id,name&status=eq.active&order=id.desc&limit=5).
 * 5. Read list responses as bare JSON arrays and use Content-Range with Prefer: count=exact for totals.
 */
```
