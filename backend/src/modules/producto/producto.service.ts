import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not } from 'typeorm';
import { Producto, EstadoProducto } from './entities/producto.entity';
import { ProductoPorcion } from './entities/producto-porcion.entity';
import { ProductoAdicion } from './entities/producto-adicion.entity';
import { Categoria, EstadoCategoria } from '../categoria/entities/categoria.entity';
import { CreateProductoDto } from './dto/create-producto.dto';
import { UpdateProductoDto } from './dto/update-producto.dto';
import { ProductoGateway } from './producto.gateway';

@Injectable()
export class ProductoService {
  constructor(
    @InjectRepository(Producto)
    private readonly productoRepository: Repository<Producto>,
    @InjectRepository(ProductoPorcion)
    private readonly porcionRepository: Repository<ProductoPorcion>,
    @InjectRepository(ProductoAdicion)
    private readonly adicionRepository: Repository<ProductoAdicion>,
    private readonly productoGateway: ProductoGateway,
  ) {}

  private normalizarPrecio(precio: unknown): number | null {
    if (
      precio === null ||
      precio === undefined ||
      String(precio).trim() === '' ||
      String(precio).trim().toLowerCase() === 'null'
    ) {
      return null;
    }

    const valorNumerico = Number(precio);
    if (Number.isNaN(valorNumerico)) {
      throw new BadRequestException('El precio debe ser un valor numérico válido');
    }

    return valorNumerico;
  }

  private normalizarBooleano(valor: unknown, valorPorDefecto: boolean): boolean {
    if (valor === undefined || valor === null || String(valor).trim() === '') {
      return valorPorDefecto;
    }
    if (typeof valor === 'boolean') {
      return valor;
    }
    const texto = String(valor).trim().toLowerCase();
    return texto === 'true' || texto === '1';
  }

  private parsearArregloJson<T>(valor: unknown): T[] | undefined {
    if (valor === undefined) {
      return undefined;
    }
    if (Array.isArray(valor)) {
      return valor as T[];
    }
    if (typeof valor === 'string') {
      const limpio = valor.trim();
      if (limpio === '') {
        return [];
      }
      try {
        const parseado = JSON.parse(limpio);
        return Array.isArray(parseado) ? (parseado as T[]) : [];
      } catch {
        return [];
      }
    }
    return undefined;
  }

  private async validarCategoriaActiva(
    categoria_id: string,
    restaurante_id: string,
  ): Promise<void> {
    if (!categoria_id) {
      throw new BadRequestException('Debe seleccionar una categoría válida');
    }

    const categoria = await this.productoRepository.manager
      .getRepository(Categoria)
      .findOne({
        where: { id: categoria_id, restaurante_id },
      });

    if (!categoria) {
      throw new BadRequestException('La categoría no pertenece a este restaurante');
    }

    if (categoria.estado !== EstadoCategoria.ACTIVA) {
      throw new BadRequestException(
        `No se puede asignar un producto activo a una categoría en estado ${categoria.estado}`,
      );
    }
  }

  private validarExclusividadPorciones(
    precio: number | null,
    tienePorciones: boolean,
  ): void {
    if (precio !== null && precio < 0) {
      throw new BadRequestException('El precio base no puede ser negativo');
    }

    const tienePrecioBase = precio !== null && precio >= 0;

    if (tienePorciones && tienePrecioBase) {
      throw new BadRequestException(
        'Un producto con porciones no debe tener precio base; deje precio en null',
      );
    }

    if (!tienePorciones && !tienePrecioBase) {
      throw new BadRequestException(
        'El producto debe tener un precio base o al menos una porción definida',
      );
    }
  }

  async crear(
    restaurante_id: string,
    dto: CreateProductoDto,
  ): Promise<Producto> {
    const rawDto = dto as any;
    const nombreLimpio = String(rawDto.nombre ?? '').trim();

    if (!nombreLimpio) {
      throw new BadRequestException('El nombre del producto es obligatorio');
    }

    const existe = await this.productoRepository.findOne({
      where: {
        restaurante_id,
        nombre: nombreLimpio,
        estado: Not(EstadoProducto.RETIRADO),
      },
    });

    if (existe) {
      throw new BadRequestException('Ya existe un producto con este nombre');
    }

    const arrPorciones =
      this.parsearArregloJson<any>(rawDto.porciones ?? rawDto.gramajes) ?? [];
    const porcionesValidas = arrPorciones.filter(
      (p: any) => Number(p?.gramos) > 0,
    );

    const arrAdiciones =
      this.parsearArregloJson<any>(
        rawDto.adiciones ?? rawDto.toppings ?? rawDto.extras,
      ) ?? [];

    const precioNormalizado = this.normalizarPrecio(rawDto.precio);

    await this.validarCategoriaActiva(rawDto.categoria_id, restaurante_id);
    this.validarExclusividadPorciones(
      precioNormalizado,
      porcionesValidas.length > 0,
    );

    const productoId = await this.productoRepository.manager.transaction(
      async (manager) => {
        const repoProducto = manager.getRepository(Producto);
        const repoPorcion = manager.getRepository(ProductoPorcion);
        const repoAdicion = manager.getRepository(ProductoAdicion);

        const producto = repoProducto.create({
          restaurante_id,
          categoria_id: rawDto.categoria_id,
          nombre: nombreLimpio,
          descripcion:
            rawDto.descripcion !== undefined && rawDto.descripcion !== null
              ? String(rawDto.descripcion).trim()
              : null,
          imagen_url: rawDto.imagen_url ? String(rawDto.imagen_url).trim() : '',
          precio: porcionesValidas.length > 0 ? null : precioNormalizado,
          disponible: this.normalizarBooleano(rawDto.disponible, true),
          estado: EstadoProducto.ACTIVO,
        } as any);

        const productoGuardado: any = await repoProducto.save(producto);
        const nuevoId: string = productoGuardado.id;

        if (porcionesValidas.length > 0) {
          for (const pDto of porcionesValidas) {
            const nuevaPorcion = repoPorcion.create({
              producto: { id: nuevoId },
              producto_id: nuevoId,
              gramos: Number(pDto.gramos),
              precio: Number(pDto.precio) || 0,
            } as any);
            await repoPorcion.save(nuevaPorcion);
          }
        }

        if (arrAdiciones.length > 0) {
          for (const aDto of arrAdiciones) {
            if (!aDto?.nombre || !String(aDto.nombre).trim()) continue;
            const nuevaAdicion = repoAdicion.create({
              producto: { id: nuevoId },
              producto_id: nuevoId,
              nombre: String(aDto.nombre).trim(),
              precio: Number(aDto.precio) || 0,
            } as any);
            await repoAdicion.save(nuevaAdicion);
          }
        }

        return nuevoId;
      },
    );

    this.productoGateway.notificarCambioMenu();
    return await this.obtenerPorId(productoId, restaurante_id);
  }

  async obtenerPorRestaurante(
    restaurante_id: string,
    soloActivos: boolean = true,
  ): Promise<Producto[]> {
    const query = this.productoRepository
      .createQueryBuilder('p')
      .innerJoinAndSelect('p.categoria', 'categoria')
      .leftJoinAndSelect('p.porciones', 'porciones')
      .leftJoinAndSelect('p.adiciones', 'adiciones')
      .where('p.restaurante_id = :restaurante_id', { restaurante_id })
      .andWhere('p.estado != :retirado', { retirado: EstadoProducto.RETIRADO });

    if (soloActivos) {
      query
        .andWhere('p.disponible = true')
        .andWhere('p.estado = :estado', { estado: EstadoProducto.ACTIVO })
        .andWhere('categoria.estado = :catActiva', {
          catActiva: EstadoCategoria.ACTIVA,
        });
    }

    return await query.orderBy('p.nombre', 'ASC').getMany();
  }

  async obtenerPorCategoria(
    categoria_id: string,
    restaurante_id: string,
  ): Promise<Producto[]> {
    return await this.productoRepository
      .createQueryBuilder('p')
      .innerJoinAndSelect('p.categoria', 'categoria')
      .leftJoinAndSelect('p.porciones', 'porciones')
      .leftJoinAndSelect('p.adiciones', 'adiciones')
      .where('p.categoria_id = :categoria_id', { categoria_id })
      .andWhere('p.restaurante_id = :restaurante_id', { restaurante_id })
      .andWhere('p.disponible = true')
      .andWhere('p.estado = :estado', { estado: EstadoProducto.ACTIVO })
      .andWhere('categoria.estado = :catActiva', {
        catActiva: EstadoCategoria.ACTIVA,
      })
      .orderBy('p.nombre', 'ASC')
      .getMany();
  }

  async obtenerPorId(
    id: string,
    restaurante_id: string,
  ): Promise<Producto> {
    const producto = await this.productoRepository.findOne({
      where: {
        id,
        restaurante_id,
        estado: Not(EstadoProducto.RETIRADO),
      },
      relations: ['categoria', 'porciones', 'adiciones'],
    });

    if (!producto) {
      throw new NotFoundException('Producto no encontrado');
    }

    return producto;
  }

  async actualizar(
    id: string,
    restaurante_id: string,
    dto: UpdateProductoDto,
  ): Promise<Producto> {
    const productoActual = await this.obtenerPorId(id, restaurante_id);
    const rawDto = dto as any;

    const arrPorciones = this.parsearArregloJson<any>(
      rawDto.porciones ?? rawDto.gramajes,
    );
    const arrAdiciones = this.parsearArregloJson<any>(
      rawDto.adiciones ?? rawDto.toppings ?? rawDto.extras,
    );

    const datosActualizar: Record<string, any> = {};

    if (rawDto.nombre !== undefined) {
      const nombreLimpio = String(rawDto.nombre).trim();
      if (!nombreLimpio) {
        throw new BadRequestException('El nombre del producto no puede estar vacío');
      }
      if (nombreLimpio !== productoActual.nombre) {
        const duplicado = await this.productoRepository.findOne({
          where: {
            id: Not(id),
            restaurante_id,
            nombre: nombreLimpio,
            estado: Not(EstadoProducto.RETIRADO),
          },
        });
        if (duplicado) {
          throw new BadRequestException('Ya existe otro producto con este nombre');
        }
      }
      datosActualizar.nombre = nombreLimpio;
    }

    if (rawDto.descripcion !== undefined) {
      datosActualizar.descripcion =
        rawDto.descripcion !== null ? String(rawDto.descripcion).trim() : null;
    }

    if (rawDto.categoria_id !== undefined) {
      datosActualizar.categoria_id = rawDto.categoria_id;
    }

    if (rawDto.imagen_url !== undefined) {
      datosActualizar.imagen_url = rawDto.imagen_url
        ? String(rawDto.imagen_url).trim()
        : '';
    }

    if (rawDto.estado !== undefined) {
      datosActualizar.estado = rawDto.estado;
    }

    if (rawDto.disponible !== undefined) {
      datosActualizar.disponible = this.normalizarBooleano(
        rawDto.disponible,
        productoActual.disponible,
      );
    }

    const estadoFinal: EstadoProducto =
      datosActualizar.estado ?? productoActual.estado;
    const categoriaFinal: string =
      datosActualizar.categoria_id ?? productoActual.categoria_id;

    if (estadoFinal === EstadoProducto.ACTIVO) {
      await this.validarCategoriaActiva(categoriaFinal, restaurante_id);
    } else {
      datosActualizar.disponible = false;
    }

    const precioNormalizado =
      rawDto.precio !== undefined
        ? this.normalizarPrecio(rawDto.precio)
        : productoActual.precio !== null && productoActual.precio !== undefined
          ? Number(productoActual.precio)
          : null;

    if (arrPorciones !== undefined) {
      const porcionesValidas = arrPorciones.filter(
        (p: any) => Number(p?.gramos) > 0,
      );
      this.validarExclusividadPorciones(
        precioNormalizado,
        porcionesValidas.length > 0,
      );
      datosActualizar.precio =
        porcionesValidas.length > 0 ? null : precioNormalizado;
    } else if (rawDto.precio !== undefined) {
      const tienePorcionesActuales = (productoActual.porciones?.length || 0) > 0;
      this.validarExclusividadPorciones(
        precioNormalizado,
        tienePorcionesActuales,
      );
      datosActualizar.precio = tienePorcionesActuales ? null : precioNormalizado;
    }

    await this.productoRepository.manager.transaction(async (manager) => {
      const repoProducto = manager.getRepository(Producto);
      const repoPorcion = manager.getRepository(ProductoPorcion);
      const repoAdicion = manager.getRepository(ProductoAdicion);

      if (arrPorciones !== undefined) {
        const porcionesValidas = arrPorciones.filter(
          (p: any) => Number(p?.gramos) > 0,
        );
        const porcionesActuales = await repoPorcion.find({
          where: { producto_id: id } as any,
        });
        const idsEnDto = porcionesValidas
          .filter((p: any) => p.id)
          .map((p: any) => p.id);

        for (const pDto of porcionesValidas) {
          if (pDto.id) {
            await repoPorcion.update(pDto.id, {
              gramos: Number(pDto.gramos),
              precio: Number(pDto.precio) || 0,
            });
          } else {
            const nuevaPorcion = repoPorcion.create({
              producto: { id },
              producto_id: id,
              gramos: Number(pDto.gramos),
              precio: Number(pDto.precio) || 0,
            } as any);
            await repoPorcion.save(nuevaPorcion);
          }
        }

        for (const porcionActual of porcionesActuales) {
          if (!idsEnDto.includes(porcionActual.id)) {
            await repoPorcion.delete(porcionActual.id);
          }
        }
      }

      if (arrAdiciones !== undefined) {
        const adicionesActuales = await repoAdicion.find({
          where: { producto_id: id } as any,
        });
        const idsAdicionesEnDto = arrAdiciones
          .filter((a: any) => a?.id)
          .map((a: any) => a.id);

        for (const aDto of arrAdiciones) {
          if (!aDto?.nombre || !String(aDto.nombre).trim()) continue;
          if (aDto.id) {
            await repoAdicion.update(aDto.id, {
              nombre: String(aDto.nombre).trim(),
              precio: Number(aDto.precio) || 0,
            });
          } else {
            const nuevaAdicion = repoAdicion.create({
              producto: { id },
              producto_id: id,
              nombre: String(aDto.nombre).trim(),
              precio: Number(aDto.precio) || 0,
            } as any);
            await repoAdicion.save(nuevaAdicion);
          }
        }

        for (const adicionActual of adicionesActuales) {
          if (!idsAdicionesEnDto.includes(adicionActual.id)) {
            await repoAdicion.delete(adicionActual.id);
          }
        }
      }

      if (Object.keys(datosActualizar).length > 0) {
        await repoProducto.update(id, datosActualizar);
      }
    });

    this.productoGateway.notificarCambioMenu();
    return await this.obtenerPorId(id, restaurante_id);
  }

  async toggleDisponibilidad(
    id: string,
    restaurante_id: string,
  ): Promise<Producto> {
    const producto = await this.obtenerPorId(id, restaurante_id);
    if (producto.estado !== EstadoProducto.ACTIVO) {
      throw new BadRequestException(
        'Solo se puede cambiar la disponibilidad diaria de productos en estado ACTIVO',
      );
    }
    if (!producto.disponible) {
      await this.validarCategoriaActiva(producto.categoria_id, restaurante_id);
    }
    producto.disponible = !producto.disponible;
    const actualizado = await this.productoRepository.save(producto);
    this.productoGateway.notificarCambioMenu();
    return actualizado;
  }

  async retirar(id: string, restaurante_id: string): Promise<Producto> {
    const producto = await this.obtenerPorId(id, restaurante_id);
    producto.estado = EstadoProducto.RETIRADO;
    producto.disponible = false;
    const retirado = await this.productoRepository.save(producto);
    this.productoGateway.notificarCambioMenu();
    return retirado;
  }

  async verificarDisponibilidad(productIds: string[]): Promise<string[]> {
    if (!productIds || productIds.length === 0) {
      return [];
    }

    const productos = await this.productoRepository
      .createQueryBuilder('p')
      .innerJoin('p.categoria', 'categoria')
      .whereInIds(productIds)
      .andWhere(
        '(p.disponible = false OR p.estado != :prodActivo OR categoria.estado != :catActiva)',
        {
          prodActivo: EstadoProducto.ACTIVO,
          catActiva: EstadoCategoria.ACTIVA,
        },
      )
      .select(['p.id', 'p.nombre'])
      .getMany();

    return productos.map((p) => p.id);
  }
}